// Quota-aware primary_then_fallback router: I/O orchestration only. The static part of every
// decision (registry lookup, policy route order, capability match, admission) comes from the
// Rust core's `plan_routes`; this loop adds the dynamic checks (ledger, kill switches,
// breaker, budget) and calls the providers.
//
// - quota_exhausted / unavailable / auth   -> may fall back to the next route.
// - billing (unknown or bad billing state) -> stop immediately, no fallback (fail closed).
// - client_error                           -> returned to the caller, no fallback.
// - A successful response (including refusals / content_filter) is final.
// - Once a stream is handed to the caller there is no retry or fallback.
// - Ledger unreadable                      -> stop immediately (billing unknown).
import { planRoutes, servableModels, estimateTokens } from './core.ts';
import { isDisabled, setDisabled, type Ticket } from './budget.ts';
import type { Deps } from './runtime.ts';
import type { ChatResult } from '../providers/types.ts';

export const EXHAUSTED = 'ZERO_COST_CAPACITY_EXHAUSTED';
export const BILLING_UNVERIFIED = 'ZERO_COST_BILLING_UNVERIFIED';

export interface Attempt { provider: string; outcome: string; code?: string }
export type Routed =
  | { ok: true; provider: string; upstream: string; result: Extract<ChatResult, { ok: true }>; ticket: Ticket; attempts: Attempt[] }
  | { ok: false; status: number; code: string; message: string; attempts: Attempt[] };

const adapters = (deps: Deps) => Object.keys(deps.providers).filter((k) => deps.providers[k]);

/** Public ids of models with at least one statically admitted route (GET /v1/models). */
export function servableModelIds(deps: Deps, now = Date.now()): string[] {
  return servableModels({ policy: deps.policy, registry: deps.registry, evidence: deps.evidence, env: deps.env, adapters: adapters(deps), now });
}

export async function routeChat({ body, needs, deps, signal, now = Date.now() }: { body: any; needs: string[]; deps: Deps; signal?: AbortSignal | null; now?: number }): Promise<Routed> {
  const { policy, store, providers, budget, breaker } = deps;
  const attempts: Attempt[] = [];
  const exhausted = (): Routed => ({
    ok: false, status: policy.routing.exhaustion.http_status, code: EXHAUSTED,
    message: 'No zero-cost capacity is available for this request.', attempts,
  });
  const billingStop = (provider: string, reason: string): Routed => {
    attempts.push({ provider, outcome: reason });
    return { ok: false, status: 503, code: BILLING_UNVERIFIED, message: 'Billing state could not be verified; failing closed.', attempts };
  };

  const plan = planRoutes({ policy, registry: deps.registry, evidence: deps.evidence, env: deps.env, model: body.model, needs, adapters: adapters(deps), now });
  if (!plan.found) return { ok: false, status: 404, code: 'model_not_found', message: `Model ${body.model} is not available.`, attempts };

  const maxRetries: number = policy.routing.max_retries;
  for (const { provider, upstream, outcome } of plan.routes) {
    if (outcome !== 'ok') { attempts.push({ provider, outcome }); continue; }
    const adapter = providers[provider]!;
    if (!store) return billingStop(provider, 'ledger_unavailable');
    if (await isDisabled(store, provider, upstream)) { attempts.push({ provider, outcome: 'disabled' }); continue; }
    if (breaker.isOpen(provider, now)) { attempts.push({ provider, outcome: 'circuit_open' }); continue; }

    const reserveTokens = estimateTokens(body);
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const r = await budget.reserve(provider, upstream, reserveTokens, now);
      if (!r.ok) {
        if (r.reason === 'ledger_unavailable') return billingStop(provider, 'ledger_unavailable');
        attempts.push({ provider, outcome: r.reason });
        break; // budget exhausted -> next route
      }

      const result = await adapter.chat({ upstream, body, signal });
      if (result.ok) {
        breaker.success(provider);
        attempts.push({ provider, outcome: 'ok' });
        return { ok: true, provider, upstream, result, ticket: r.ticket, attempts };
      }

      attempts.push({ provider, outcome: result.kind, code: result.code ?? undefined });
      if (result.disable) await setDisabled(store, provider, result.disable === 'model' ? upstream : null, result.code ?? result.kind, now);

      if (result.kind === 'unavailable') {
        // Tokens may have been consumed (e.g. timeout); keep the reservation.
        breaker.failure(provider, now);
        if (attempt < maxRetries && !breaker.isOpen(provider, now)) continue;
        break;
      }
      // Explicit upstream rejection: nothing was generated.
      await budget.settle(r.ticket, 0);
      if (result.kind === 'billing') return billingStop(provider, 'billing');
      if (result.kind === 'client_error') {
        return { ok: false, status: 400, code: 'upstream_rejected_request', message: 'The upstream provider rejected the request.', attempts };
      }
      break; // quota_exhausted | auth -> next route
    }
  }
  return exhausted();
}
