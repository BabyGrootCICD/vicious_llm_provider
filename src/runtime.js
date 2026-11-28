// Builds the dependency bundle for the gateway handlers from environment variables.
// Defaults are fail-closed: no evidence, no ledger, live flags off => every chat request returns 503.
import policyJson from '../config/policy.json' with { type: 'json' };
import registryJson from '../config/model-registry.json' with { type: 'json' };
import { validatePolicy, parseEvidence } from './policy.js';
import { createBudget, blobStoreAdapter } from './budget.js';
import { createBreaker } from './breaker.js';
import { parseTokenHashes, createRateLimiter } from './auth.js';
import { createTencentProvider } from '../providers/tencent/models.js';
import { createAlibabaProvider } from '../providers/alibaba/model-studio.js';

export const LEDGER_STORE_NAME = 'zero-cost-ledger';

/**
 * Resolve the ledger store. In Makers Cloud Functions this is an @edgeone/pages-blob store.
 * The package is imported lazily so offline tests and the local mock need no npm install.
 * Any failure returns null, which makes the budget deny every live call.
 */
export async function resolveLedgerStore(env) {
  if (env.LEDGER_BACKEND !== 'makers-blob') return null;
  try {
    const { getStore } = await import('@edgeone/pages-blob');
    return blobStoreAdapter(getStore(LEDGER_STORE_NAME));
  } catch {
    return null;
  }
}

export function buildDeps(env = {}, overrides = {}) {
  const policy = overrides.policy ?? policyJson;
  const registry = overrides.registry ?? registryJson;
  const evidence = overrides.evidence !== undefined ? overrides.evidence : parseEvidence(env.PROVIDER_EVIDENCE_JSON);
  const store = overrides.store ?? null;
  const pv = validatePolicy(policy);
  return {
    env,
    policy,
    policyOk: pv.ok,
    policyErrors: pv.errors,
    registry,
    evidence,
    store,
    budget: createBudget({ store, policy, evidence }),
    breaker: createBreaker(policy.routing?.circuit_breaker),
    tokenHashes: overrides.tokenHashes ?? parseTokenHashes(env.GATEWAY_TOKEN_SHA256),
    rateLimiter: createRateLimiter(policy.limits?.requests_per_minute_per_token ?? 1),
    providers: overrides.providers ?? {
      tencent: createTencentProvider(env),
      alibaba: createAlibabaProvider(env),
    },
    logSink: overrides.logSink,
    clock: overrides.clock ?? Date.now,
  };
}

let cached = null;
/** Per-instance cached deps for Makers function handlers. */
export async function depsFromContext(context) {
  if (cached) return cached;
  const env = { ...(context?.env ?? {}) };
  const store = await resolveLedgerStore(env);
  cached = buildDeps(env, store ? { store } : {});
  return cached;
}
