// Platform-independent request handlers: (Request, deps) => Response.
import { authenticate } from './auth.ts';
import { errorResponse, json, readJsonBody, meterSse, SSE_HEADERS } from './http.ts';
import { validateChatRequest } from './core.ts';
import { routeChat, servableModelIds } from './router.ts';
import { logEvent, type LogFields } from './log.ts';
import type { Deps } from './runtime.ts';

async function guard(request: Request, deps: Deps): Promise<{ res: Response; caller?: undefined } | { res?: undefined; caller: string }> {
  if (!deps.policyOk) return { res: errorResponse(503, 'ZERO_COST_POLICY_INVALID', 'Gateway policy failed validation; all inference is disabled.', 'server_error') };
  const auth = await authenticate(request, deps.tokenHashes);
  if (!auth.ok) return { res: errorResponse(401, 'invalid_api_key', 'Missing or invalid bearer token.', 'authentication_error', { 'www-authenticate': 'Bearer' }) };
  if (!deps.rateLimiter.allow(auth.id)) return { res: errorResponse(429, 'rate_limit_exceeded', 'Too many requests.', 'rate_limit_error') };
  return { caller: auth.id };
}

export async function handleModels(request: Request, deps: Deps): Promise<Response> {
  if (request.method !== 'GET') return errorResponse(405, 'method_not_allowed', 'Use GET.');
  try {
    const g = await guard(request, deps);
    if (g.res) return g.res;
    const data = servableModelIds(deps, deps.clock())
      .map((id) => ({ id, object: 'model', created: 0, owned_by: 'zero-cost-serverless-llm' }));
    return json(200, { object: 'list', data });
  } catch (e) {
    return crash(e, deps);
  }
}

function crash(e: unknown, deps: Deps | undefined): Response {
  const err = e as { name?: string; message?: string } | undefined;
  const name = err?.name ?? 'Error';
  const message = String(err?.message ?? '').slice(0, 120);
  logEvent({ event: 'chat_crash', error: name, message }, deps?.logSink);
  return errorResponse(500, 'gateway_internal_error', `Gateway error (${name}: ${message}). No tokens were spent.`, 'server_error');
}

/** Never let an exception become a platform 502: answer with an OpenAI-style 500 (error class only, no content). */
export async function handleChat(request: Request, deps: Deps): Promise<Response> {
  try {
    return await handleChatInner(request, deps);
  } catch (e) {
    return crash(e, deps);
  }
}

async function handleChatInner(request: Request, deps: Deps): Promise<Response> {
  const started = Date.now();
  const rid = crypto.randomUUID();
  const log = (f: LogFields) => logEvent({ event: 'chat', request_id: rid, latency_ms: Date.now() - started, ...f }, deps.logSink);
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

export function handleHealth(): Response {
  return json(200, { status: 'ok', service: 'zero-cost-serverless-llm' });
}
