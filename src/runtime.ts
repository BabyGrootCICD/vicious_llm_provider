// Builds the dependency bundle for the gateway handlers from environment variables.
// Defaults are fail-closed: no evidence, no ledger, live flags off => every chat request returns 503.
import policyJson from '../config/policy.json' with { type: 'json' };
import registryJson from '../config/model-registry.json' with { type: 'json' };
import { parseEvidence, validatePolicy, CoreError } from './core.ts';
import { createBudget, blobStoreAdapter, type Budget, type Store } from './budget.ts';
import { createBreaker, type Breaker } from './breaker.ts';
import { parseTokenHashes, createRateLimiter, type RateLimiter } from './auth.ts';
import { createTencentProvider } from '../providers/tencent/models.ts';
import { createStudioProvider } from '../providers/tencent/studio.ts';
import { createModalProvider } from '../providers/modal.ts';
import { createAlibabaProvider } from '../providers/alibaba/model-studio.ts';
import type { Provider } from '../providers/types.ts';
import type { LogSink } from './log.ts';
import bundledEvidence from './evidence.generated.ts';

export type Env = Record<string, string | undefined>;

export interface Deps {
  env: Env;
  policy: any;
  policyOk: boolean;
  policyErrors: string[];
  registry: any;
  evidence: any;
  store: Store | null;
  budget: Budget;
  breaker: Breaker;
  tokenHashes: string[];
  rateLimiter: RateLimiter;
  providers: Partial<Record<string, Provider>>;
  logSink?: LogSink;
  clock: () => number;
}

export interface DepsOverrides {
  policy?: unknown;
  registry?: unknown;
  evidence?: unknown;
  store?: Store | null;
  tokenHashes?: string[];
  providers?: Partial<Record<string, Provider>>;
  logSink?: LogSink;
  clock?: () => number;
}

/**
 * Evidence source, in order: PROVIDER_EVIDENCE_JSON env var (override), then the copy bundled
 * into the build artifact by `zc build`. Makers env values are capped at 1000 characters, which
 * is too small for multi-model evidence, hence the bundled copy.
 */
export function resolveEvidence(env: Env, bundled: unknown = bundledEvidence): any {
  const fromEnv = parseEvidence(env.PROVIDER_EVIDENCE_JSON);
  if (fromEnv) return fromEnv;
  return bundled && (bundled as { schema_version?: unknown }).schema_version === 1 ? bundled : null;
}

export const LEDGER_STORE_NAME = 'zero-cost-ledger';

/**
 * Resolve the ledger store. In Makers Cloud Functions this is an @edgeone/pages-blob store
 * (vendored into the artifact). Imported lazily so tests and the local mock need no install.
 * Any failure returns null, which makes the budget deny every live call.
 */
export async function resolveLedgerStore(env: Env): Promise<Store | null> {
  if (env.LEDGER_BACKEND !== 'makers-blob') return null;
  try {
    // Must stay a LITERAL specifier: the Makers function bundler only includes statically
    // visible imports (a variable specifier left the SDK out -> no ledger -> fail closed).
    const { getStore } = await import('@edgeone/pages-blob');
    return blobStoreAdapter(getStore(LEDGER_STORE_NAME));
  } catch {
    return null;
  }
}

export function buildDeps(env: Env = {}, overrides: DepsOverrides = {}): Deps {
  const policy: any = overrides.policy ?? policyJson;
  const registry: any = overrides.registry ?? registryJson;
  const evidence = overrides.evidence !== undefined ? overrides.evidence : resolveEvidence(env);
  const store = overrides.store ?? null;
  let pv: { ok: boolean; errors: string[] };
  try {
    pv = validatePolicy(policy);
  } catch (e) {
    // The decision core is unavailable: treat the policy as invalid (all inference disabled).
    pv = { ok: false, errors: [e instanceof CoreError ? e.message : 'core unavailable'] };
  }
  return {
    env,
    policy,
    policyOk: pv.ok,
    policyErrors: pv.errors,
    registry,
    evidence,
    store,
    budget: createBudget({ store, policy, evidence }),
    breaker: createBreaker(policy?.routing?.circuit_breaker),
    tokenHashes: overrides.tokenHashes ?? safeHashes(env.GATEWAY_TOKEN_SHA256),
    rateLimiter: createRateLimiter(policy?.limits?.requests_per_minute_per_token ?? 1),
    providers: overrides.providers ?? {
      tencent: createTencentProvider(env),
      studio: createStudioProvider(env),
      modal: createModalProvider(env),
      alibaba: createAlibabaProvider(env),
    },
    logSink: overrides.logSink,
    clock: overrides.clock ?? Date.now,
  };
}

function safeHashes(raw: unknown): string[] {
  try { return parseTokenHashes(raw); } catch { return []; }
}

let cached: Deps | null = null;
/** Per-instance cached deps for Makers function handlers. */
export async function depsFromContext(context: { env?: Env } | undefined): Promise<Deps> {
  if (cached) return cached;
  const env: Env = { ...(context?.env ?? {}) };
  const store = await resolveLedgerStore(env);
  cached = buildDeps(env, store ? { store } : {});
  return cached;
}
