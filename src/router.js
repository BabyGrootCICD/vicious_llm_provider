// Quota-aware primary_then_fallback router.
//
// Rules (config/policy.json routing):
// - Only admitted, allowlisted, capability-matching, non-disabled routes are tried, in policy order.
// - quota_exhausted / unavailable / auth   -> may fall back to the next route.
// - billing (unknown or bad billing state) -> stop immediately, no fallback (fail closed).
// - client_error                           -> returned to the caller, no fallback.
// - A successful response (including refusals / content_filter) is final.
// - Once a stream is handed to the caller there is no retry or fallback.
// - Ledger unreadable                      -> stop immediately (billing unknown).
import { admitProvider, routeProviders } from './policy.js';
import { estimateTokens, isDisabled, setDisabled } from './budget.js';

export const EXHAUSTED = 'ZERO_COST_CAPACITY_EXHAUSTED';
export const BILLING_UNVERIFIED = 'ZERO_COST_BILLING_UNVERIFIED';

export function findModel(registry, id) {
  return (registry?.models ?? []).find((m) => m.id === id) ?? null;
}

/** Order a registry entry's routes by policy order, dropping providers not in the policy. */
export function orderedRoutes(policy, entry) {
  const order = routeProviders(policy);
  return (entry?.routes ?? [])
    .filter((r) => order.includes(r.provider))
    .sort((a, b) => order.indexOf(a.provider) - order.indexOf(b.provider));
}

/** Is at least one route of this model statically admitted right now? (used by GET /v1/models) */
export function isModelServable(deps, entry, now = Date.now()) {
  return orderedRoutes(deps.policy, entry).some((r) =>
    deps.providers[r.provider] &&
    admitProvider({ provider: r.provider, model: r.upstream, policy: deps.policy, evidence: deps.evidence, env: deps.env, now }).admitted);
}

/**
 * @param body   validated + normalised request (src/validate.js)
 * @param needs  required capabilities
 * @returns {Promise<{ok:true, provider, upstream, result, ticket, attempts}|{ok:false, status, code, message, attempts, result?}>}
 */
export async function routeChat({ body, needs, deps, signal, now = Date.now() }) {
  const { policy, registry, evidence, env, store, providers, budget, breaker } = deps;
  const attempts = [];
  const exhausted = () => ({
    ok: false,
    status: policy.routing.exhaustion.http_status,
    code: EXHAUSTED,
    message: 'No zero-cost capacity is available for this request.',
    attempts,
  });
  const billingStop = (provider, reason) => {
    attempts.push({ provider, outcome: reason });
    return { ok: false, status: 503, code: BILLING_UNVERIFIED, message: 'Billing state could not be verified; failing closed.', attempts };
  };

  const entry = findModel(registry, body.model);
  if (!entry) return { ok: false, status: 404, code: 'model_not_found', message: `Model ${body.model} is not available.`, attempts };

  const maxRetries = policy.routing.max_retries;
  for (const route of orderedRoutes(policy, entry)) {
    const { provider, upstream } = route;
    const caps = route.capabilities ?? entry.capabilities ?? {};
    if (!needs.every((c) => caps[c] === true)) { attempts.push({ provider, outcome: 'capability_mismatch' }); continue; }

    const adm = admitProvider({ provider, model: upstream, policy, evidence, env, now });
    if (!adm.admitted) { attempts.push({ provider, outcome: adm.reason }); continue; }

    const adapter = providers[provider];
    if (!adapter) { attempts.push({ provider, outcome: 'adapter_missing' }); continue; }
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
