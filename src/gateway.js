// Platform-independent request handlers: (Request, deps) => Response.
import { authenticate } from './auth.js';
import { errorResponse, json, readJsonBody, meterSse, SSE_HEADERS } from './http.js';
import { validateChatRequest } from './validate.js';
import { routeChat, isModelServable } from './router.js';
import { logEvent } from './log.js';

function requestId() {
  return crypto.randomUUID();
}

async function guard(request, deps) {
  if (!deps.policyOk) return { res: errorResponse(503, 'ZERO_COST_POLICY_INVALID', 'Gateway policy failed validation; all inference is disabled.', 'server_error') };
  const auth = await authenticate(request, deps.tokenHashes);
  if (!auth.ok) return { res: errorResponse(401, 'invalid_api_key', 'Missing or invalid bearer token.', 'authentication_error', { 'www-authenticate': 'Bearer' }) };
  if (!deps.rateLimiter.allow(auth.id)) return { res: errorResponse(429, 'rate_limit_exceeded', 'Too many requests.', 'rate_limit_error') };
  return { caller: auth.id };
}

export async function handleModels(request, deps) {
  if (request.method !== 'GET') return errorResponse(405, 'method_not_allowed', 'Use GET.');
  const g = await guard(request, deps);
  if (g.res) return g.res;
  const data = (deps.registry.models ?? [])
    .filter((m) => isModelServable(deps, m, deps.clock()))
    .map((m) => ({ id: m.id, object: 'model', created: 0, owned_by: 'zero-cost-serverless-llm' }));
  return json(200, { object: 'list', data });
}

/** Never let an exception become a platform 502: answer with an OpenAI-style 500 (error class only, no content). */
export async function handleChat(request, deps) {
  try {
    return await handleChatInner(request, deps);
  } catch (e) {
    logEvent({ event: 'chat_crash', error: e?.name ?? 'Error', message: String(e?.message ?? '').slice(0, 120) }, deps?.logSink);
    return errorResponse(500, 'gateway_internal_error', `Gateway error (${e?.name ?? 'Error'}: ${String(e?.message ?? '').slice(0, 120)}). No tokens were spent.`, 'server_error');
  }
}

async function handleChatInner(request, deps) {
  const started = Date.now();
  const rid = requestId();
  const log = (f) => logEvent({ event: 'chat', request_id: rid, latency_ms: Date.now() - started, ...f }, deps.logSink);
  const hdr = { 'x-request-id': rid };

  if (request.method !== 'POST') return errorResponse(405, 'method_not_allowed', 'Use POST.', 'invalid_request_error', hdr);
  const g = await guard(request, deps);
  if (g.res) { log({ status: g.res.status }); return g.res; }

  const parsed = await readJsonBody(request, deps.policy.limits.max_body_bytes);
  if (!parsed.ok) { log({ caller: g.caller, status: parsed.status, code: parsed.code }); return errorResponse(parsed.status, parsed.code, parsed.message, 'invalid_request_error', hdr); }
  const v = validateChatRequest(parsed.value, deps.policy.limits);
  if (!v.ok) { log({ caller: g.caller, status: 400, code: v.code }); return errorResponse(400, v.code, v.message, 'invalid_request_error', hdr); }

  const routed = await routeChat({ body: v.value, needs: v.needs, deps, signal: request.signal, now: deps.clock() });
  const attempts = routed.attempts.map((a) => `${a.provider}:${a.outcome}`).join(',');
  if (!routed.ok) {
    log({ caller: g.caller, model: v.value.model, status: routed.status, code: routed.code, attempts });
    const type = routed.status === 404 ? 'invalid_request_error' : 'server_error';
    return errorResponse(routed.status, routed.code, routed.message, type, hdr);
  }

  const { provider, upstream, result, ticket } = routed;
  const outHdr = { ...hdr, 'x-zero-cost-provider': provider };
  if (result.stream) {
    log({ caller: g.caller, model: v.value.model, provider, upstream, status: 200, stream: true, reserved_tokens: ticket.reserved, attempts });
    const metered = meterSse(result.stream, (total) => deps.budget.settle(ticket, total ?? ticket.reserved));
    return new Response(metered, { status: 200, headers: { ...SSE_HEADERS, ...outHdr } });
  }

  const total = result.json?.usage?.total_tokens;
  await deps.budget.settle(ticket, Number.isFinite(total) ? total : ticket.reserved);
  log({ caller: g.caller, model: v.value.model, provider, upstream, status: 200, stream: false, reserved_tokens: ticket.reserved, total_tokens: total, attempts });
  const body = { ...result.json, model: v.value.model };
  return json(200, body, outHdr);
}

export function handleHealth() {
  return json(200, { status: 'ok', service: 'zero-cost-serverless-llm' });
}
