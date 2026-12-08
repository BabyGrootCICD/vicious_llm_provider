// Cloud Studio GPU-minute ledger. The free high-performance workspace has no API, so the
// gateway can neither see nor stop it: the watchdog inside the workspace (studio/watchdog.py)
// counts its own running minutes and reports them here once a minute. This ledger keeps the
// highest count seen for the month (it survives a rebuilt workspace), and the watchdog adopts
// the higher of the two before deciding to shut down. The chat page reads it for its status.
//
// Month: Cloud Studio quota is per calendar month; counted in Beijing time (UTC+8), the zone the
// console uses. Unverified against the console: see docs/OPERATIONS.md.
import { studioMinuteCap } from './core.ts';
import type { Store } from './budget.ts';

export const HEARTBEAT_KEY = 'studio/heartbeat';
/** A heartbeat older than this means the workspace is stopped (watchdog posts every minute). */
export const RUNNING_WINDOW_MS = 3 * 60_000;
const CST_OFFSET_MS = 8 * 3600_000;

export const studioMonth = (now: number): string => new Date(now + CST_OFFSET_MS).toISOString().slice(0, 7);
export const minutesKey = (now: number): string => `studio/gpu_minutes/${studioMonth(now)}`;

export interface StudioUsage {
  month: string;
  minutes_used: number;
  minutes_cap: number;
  free_minutes: number;
  idle_stop_minutes: number;
  exhausted: boolean;
  running: boolean;
  last_heartbeat: string | null;
  source: string;
}

function num(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : v == null ? 0 : null;
}

export async function studioUsage(store: Store, policy: any, now: number): Promise<StudioUsage> {
  const used = num(await store.get(minutesKey(now)));
  if (used === null) throw new Error('studio ledger unreadable');
  const hb = (await store.get(HEARTBEAT_KEY)) as { at?: string } | null;
  const at = hb && typeof hb.at === 'string' ? Date.parse(hb.at) : NaN;
  const cap = studioMinuteCap(policy);
  const s = policy?.providers?.studio ?? {};
  return {
    month: studioMonth(now),
    minutes_used: used,
    minutes_cap: cap,
    free_minutes: Number(s.gpu_free_minutes_monthly ?? 0),
    idle_stop_minutes: Number(s.idle_stop_minutes ?? 0),
    exhausted: used >= cap,
    running: Number.isFinite(at) && now - at <= RUNNING_WINDOW_MS && now >= at - 60_000,
    last_heartbeat: Number.isFinite(at) ? new Date(at).toISOString() : null,
    source: String(s.quota_source ?? ''),
  };
}

/** Watchdog heartbeat: record `minutes` (monotonic per month: never lowers the count). */
export async function recordHeartbeat(store: Store, policy: any, minutes: unknown, now: number): Promise<StudioUsage> {
  const m = typeof minutes === 'number' && Number.isFinite(minutes) && minutes >= 0 && minutes <= 50_000 ? Math.ceil(minutes) : null;
  if (m === null) throw new RangeError('minutes must be a number 0..50000');
  const key = minutesKey(now);
  const prev = num(await store.get(key));
  if (prev === null) throw new Error('studio ledger unreadable');
  if (m > prev) await store.put(key, m);
  await store.put(HEARTBEAT_KEY, { at: new Date(now).toISOString() });
  return studioUsage(store, policy, now);
}
