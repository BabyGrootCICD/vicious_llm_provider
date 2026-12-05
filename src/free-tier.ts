// Free-tier metering: ledger I/O only. Limits, cycles, keys, exhaustion and the renewal decision
// come from the Rust core (crates/zc-core/src/free_tier.rs). The policy is the official
// EdgeOne Makers free edition: every resource stays under limit x budget_safety_ratio, and the
// gateway pauses itself when one runs out. Only an explicit renewal check resumes it.
//
// What is metered, and how:
//   model_tokens      self-metered per cycle by the token ledger (reserve / settle)
//   cloud_executions  self-metered: every Cloud Function invocation adds one, before auth
//   edge_executions   0: the project deploys no Edge Functions (enforced by `zc build`)
//   kv_bytes          0: the project binds no KV namespace (enforced by `zc build`)
//   blob_bytes        sum of key + value sizes in the ledger Blob store
import {
  freeTierConstants, freeTierCount, freeTierExhausted, freeTierKey, freeTierPauseFlag, freeTierRenewal, usageReport,
  type FreeTierResource, type JsonObject, type Renewal,
} from './core.ts';
import type { Store } from './budget.ts';
import { logEvent } from './log.ts';
import type { Deps } from './runtime.ts';

export const METERING: Record<FreeTierResource, string> = {
  model_tokens: 'self-metered (token ledger)',
  cloud_executions: 'self-metered (every Cloud Function call)',
  edge_executions: 'none deployed (no Edge Functions)',
  kv_bytes: 'not used (no KV binding)',
  blob_bytes: 'ledger Blob store size',
};

/** Resources that are structurally zero in this project. */
const NOT_USED: Partial<Record<FreeTierResource, number>> = { edge_executions: 0, kv_bytes: 0 };

export type CountResult = { ok: true; paused: boolean } | { ok: false };

/** The pause flag, or `undefined` when it cannot be read (callers fail closed). */
export async function readPause(store: Store): Promise<JsonObject | null | undefined> {
  try {
    const v = await store.get(freeTierConstants().flag_key);
    return v && typeof v === 'object' ? (v as JsonObject) : null;
  } catch {
    return undefined;
  }
}

/** Set the pause flag unless one is already set (keeps the first reason). */
export async function pause(deps: Deps, resource: FreeTierResource, now: number): Promise<void> {
  const store = deps.store;
  if (!store) return;
  try {
    if (await readPause(store)) return;
    await store.put(freeTierConstants().flag_key, freeTierPauseFlag(deps.policy, resource, now));
    logEvent({ event: 'free_tier_paused', reason: resource }, deps.logSink);
  } catch { /* the cap itself still denies; the flag is a convenience */ }
}

const migrated = new WeakSet<Store>();
/** Carry the old lifetime token counter into the current cycle once (overcounts: the safe side). */
async function migrateLegacy(deps: Deps, now: number): Promise<void> {
  const store = deps.store;
  if (!store || migrated.has(store)) return;
  const c = freeTierConstants();
  if (await store.get(c.legacy_migrated_key)) { migrated.add(store); return; }
  const legacy = Number((await store.get(c.legacy_tokens_key)) ?? 0);
  const key = freeTierKey(deps.policy, 'model_tokens', now);
  if (Number.isFinite(legacy) && legacy > 0) {
    const cur = Number((await store.get(key)) ?? 0);
    await store.put(key, (Number.isFinite(cur) ? cur : 0) + legacy);
  }
  await store.put(c.legacy_migrated_key, { at: new Date(now).toISOString(), carried_tokens: legacy, into: key });
  migrated.add(store);
}

/**
 * Count one Cloud Function execution. Runs before auth, because Tencent counts every call.
 * Returns ok:false when the ledger cannot be read or written (callers deny inference).
 */
export async function countExecution(deps: Deps, now: number): Promise<CountResult> {
  const store = deps.store;
  if (!store) return { ok: false };
  try {
    await migrateLegacy(deps, now);
    const key = freeTierKey(deps.policy, 'cloud_executions', now);
    const c = freeTierCount(deps.policy, 'cloud_executions', await store.get(key));
    if (!c.ok) return { ok: false };
    await store.put(key, c.new);
    if (c.exhausted) await pause(deps, 'cloud_executions', now);
    return { ok: true, paused: c.exhausted };
  } catch {
    return { ok: false };
  }
}

/** After a token-budget denial: pause when less than one full reply is left this cycle. */
export async function pauseIfTokensExhausted(deps: Deps, now: number): Promise<void> {
  if (!deps.store) return;
  try {
    const used = Number((await deps.store.get(freeTierKey(deps.policy, 'model_tokens', now))) ?? 0);
    if (Number.isFinite(used) && freeTierExhausted(deps.policy, 'model_tokens', used)) await pause(deps, 'model_tokens', now);
  } catch { /* the budget cap still denies */ }
}

async function blobBytes(store: Store): Promise<number | null> {
  if (typeof store.list !== 'function') return null;
  const entries = await store.list();
  return entries.reduce((a, e) => a + e.bytes, 0);
}

/** Raw readings for the current cycle: resource -> number, or null when unreadable. */
export async function readUsage(deps: Deps, now: number): Promise<Record<FreeTierResource, unknown>> {
  const store = deps.store!;
  const read = async (r: FreeTierResource) => {
    try { return await store.get(freeTierKey(deps.policy, r, now)); } catch { return 'unreadable'; }
  };
  let blob: number | null = null;
  try { blob = await blobBytes(store); } catch { blob = null; }
  return {
    model_tokens: await read('model_tokens'),
    cloud_executions: await read('cloud_executions'),
    edge_executions: NOT_USED.edge_executions,
    kv_bytes: NOT_USED.kv_bytes,
    blob_bytes: blob ?? 'unreadable',
  };
}

/** The JSON for GET /v1/usage. Also pauses when a cap (e.g. Blob storage) is found exceeded. */
export async function usage(deps: Deps, now: number): Promise<JsonObject> {
  const used = await readUsage(deps, now);
  const flag = await readPause(deps.store!);
  const report = usageReport(deps.policy, used, flag ?? null, now);
  for (const r of Object.keys(report.resources) as FreeTierResource[]) report.resources[r].metering = METERING[r];
  if (flag === undefined) report.paused = { reason: 'ledger_unavailable' };
  else if (!flag) {
    const over = (Object.keys(report.resources) as FreeTierResource[]).find((r) => report.resources[r].exhausted && report.resources[r].used !== null);
    if (over) {
      await pause(deps, over, now);
      report.paused = await readPause(deps.store!) ?? { reason: 'free_tier_cap_reached', resource: over };
    }
  }
  return report;
}

/** POST /v1/renewal-check: clear the pause only when the core says the cycle renewed. */
export async function renewalCheck(deps: Deps, now: number): Promise<Renewal> {
  const store = deps.store!;
  const flag = await readPause(store);
  if (flag === undefined) {
    return { renewed: false, paused: true, reason: 'ledger_unavailable', cycle_start: '', next_reset: '' };
  }
  const decision = freeTierRenewal(deps.policy, flag, await readUsage(deps, now), now);
  if (decision.renewed) {
    await store.put(freeTierConstants().flag_key, null);
    await store.put(`renewals/${decision.cycle_start.slice(0, 10)}`, { renewed_at: new Date(now).toISOString(), previous: flag });
    logEvent({ event: 'free_tier_renewed', reason: decision.cycle_start }, deps.logSink);
  }
  return decision;
}
