// Platform-independent request handlers: (Request, deps) => Response.
import { authenticate } from './auth.ts';
import { errorResponse, json, readJsonBody, meterSse, SSE_HEADERS } from './http.ts';
import { validateChatRequest } from './core.ts';
import { routeChat, servableModelIds, EXHAUSTED, BILLING_UNVERIFIED } from './router.ts';
import { countExecution, pauseIfTokensExhausted, readPause, renewalCheck, usage } from './free-tier.ts';
import { logEvent, type LogFields } from './log.ts';
import { recordHeartbeat, studioUsage } from './studio.ts';
import type { Deps } from './runtime.ts';

/**
 * Every Cloud Function call: policy check, then one free-tier execution is counted (before auth:
 * Tencent counts unauthenticated calls too), then auth and the rate limit. `inference` calls are
 * also refused while the free tier is paused, or when usage cannot be metered (fail closed).
 */
async function guard(request: Request, deps: Deps, { method, inference = false }: { method: 'GET' | 'POST'; inference?: boolean }, hdr: Record<string, string> = {}): Promise<{ res: Response; caller?: undefined } | { res?: undefined; caller: string }> {
  if (!deps.policyOk) return { res: errorResponse(503, 'ZERO_COST_POLICY_INVALID', 'Gateway policy failed validation; all inference is disabled.', 'server_error', hdr) };
  const now = deps.clock();
  const counted = deps.store ? await countExecution(deps, now) : null;
  if (request.method !== method) return { res: errorResponse(405, 'method_not_allowed', `Use ${method}.`, 'invalid_request_error', hdr) };
  const auth = await authenticate(request, deps.tokenHashes);
  if (!auth.ok) return { res: errorResponse(401, 'invalid_api_key', 'Missing or invalid bearer token.', 'authentication_error', { 'www-authenticate': 'Bearer', ...hdr }) };
  if (!deps.rateLimiter.allow(auth.id)) return { res: errorResponse(429, 'rate_limit_exceeded', 'Too many requests.', 'rate_limit_error', hdr) };
  if (inference && deps.store) {
    const unmetered = () => ({ res: errorResponse(503, BILLING_UNVERIFIED, 'Free-tier usage could not be metered; failing closed.', 'server_error', hdr) });
    if (!counted?.ok) return unmetered();
    const flag = await readPause(deps.store);
    if (flag === undefined) return unmetered();
    if (flag) {
      const msg = `Paused: free-tier ${flag.resource ?? 'resource'} reached its cap for this cycle. Next reset ${flag.next_reset ?? 'unknown'}; after that, POST /v1/renewal-check (or use Check renewal on the chat page) to resume.`;
      return { res: errorResponse(503, EXHAUSTED, msg, 'server_error', hdr) };
    }
  }
  return { caller: auth.id };
}

export async function handleModels(request: Request, deps: Deps): Promise<Response> {
  try {
    const g = await guard(request, deps, { method: 'GET' });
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

  const g = await guard(request, deps, { method: 'POST', inference: true }, hdr);
  if (g.res) { log({ status: g.res.status }); return g.res; }

  const parsed = await readJsonBody(request, deps.policy.limits.max_body_bytes);
  if (!parsed.ok) { log({ caller: g.caller, status: parsed.status, code: parsed.code }); return errorResponse(parsed.status, parsed.code, parsed.message, 'invalid_request_error', hdr); }
  const v = validateChatRequest(parsed.value, deps.policy.limits);
  if (!v.ok) { log({ caller: g.caller, status: 400, code: v.code }); return errorResponse(400, v.code, v.message, 'invalid_request_error', hdr); }

  const routed = await routeChat({ body: v.value, needs: v.needs, deps, signal: request.signal, now: deps.clock() });
  const attempts = routed.attempts.map((a) => `${a.provider}:${a.outcome}`).join(',');
  // The free-tier token budget ran out: pause the whole gateway until a renewal check.
  if (routed.attempts.some((a) => a.provider === 'tencent' && a.outcome === 'budget_exhausted')) await pauseIfTokensExhausted(deps, deps.clock());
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

/** GET /v1/usage: every free-tier resource against its cap. Reachable while paused. */
export async function handleUsage(request: Request, deps: Deps): Promise<Response> {
  try {
    const g = await guard(request, deps, { method: 'GET' });
    if (g.res) return g.res;
    if (!deps.store) return errorResponse(503, BILLING_UNVERIFIED, 'Usage ledger unavailable.', 'server_error');
    return json(200, await usage(deps, deps.clock()));
  } catch (e) {
    return crash(e, deps);
  }
}

/** POST /v1/renewal-check: resume after a pause, only once the free tier has renewed. */
export async function handleRenewalCheck(request: Request, deps: Deps): Promise<Response> {
  try {
    const g = await guard(request, deps, { method: 'POST' });
    if (g.res) return g.res;
    if (!deps.store) return errorResponse(503, BILLING_UNVERIFIED, 'Usage ledger unavailable.', 'server_error');
    return json(200, await renewalCheck(deps, deps.clock()));
  } catch (e) {
    return crash(e, deps);
  }
}

/**
 * /v1/studio/usage. GET: Cloud Studio GPU minutes this month, the cap, and whether the
 * workspace is running (recent heartbeat). POST {"minutes": n}: heartbeat from the workspace
 * watchdog. Authenticated; reachable while the gateway is paused (no inference).
 */
export async function handleStudioUsage(request: Request, deps: Deps): Promise<Response> {
  try {
    const method = request.method === 'POST' ? 'POST' : 'GET';
    const g = await guard(request, deps, { method });
    if (g.res) return g.res;
    if (!deps.store) return errorResponse(503, BILLING_UNVERIFIED, 'Usage ledger unavailable.', 'server_error');
    if (method === 'GET') return json(200, await studioUsage(deps.store, deps.policy, deps.clock()));
    const parsed = await readJsonBody(request, 1024);
    if (!parsed.ok) return errorResponse(parsed.status, parsed.code, parsed.message, 'invalid_request_error');
    try {
      return json(200, await recordHeartbeat(deps.store, deps.policy, (parsed.value as { minutes?: unknown })?.minutes, deps.clock()));
    } catch (e) {
      if (e instanceof RangeError) return errorResponse(400, 'invalid_minutes', e.message, 'invalid_request_error');
      throw e;
    }
  } catch (e) {
    return crash(e, deps);
  }
}

export function handleHealth(): Response {
  return json(200, { status: 'ok', service: 'zero-cost-serverless-llm' });
}
