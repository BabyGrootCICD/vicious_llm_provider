// Gateway-side token ledger: storage I/O only. Keys, limits (80% of the documented free quota),
// reservation and settlement decisions are made by the Rust core. Any ledger error => deny.
import { budgetLimit, disableKey, estimateTokens, ledgerKey, reserveDecision, settleValue } from './core.ts';

export { estimateTokens, disableKey };

export interface StoredEntry { key: string; bytes: number }

export interface Store {
  get(k: string): Promise<unknown>;
  put(k: string, v: unknown): Promise<void>;
  /** Every stored key with its size in bytes (key + value). Used to meter Blob storage. */
  list?(): Promise<StoredEntry[]>;
}

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

export class MemoryStore implements Store {
  m = new Map<string, unknown>();
  async get(k: string) { return this.m.has(k) ? this.m.get(k) : null; }
  async put(k: string, v: unknown) { this.m.set(k, v); }
  async list() {
    return [...this.m].map(([key, v]) => ({ key, bytes: utf8Bytes(key) + utf8Bytes(JSON.stringify(v ?? null)) }));
  }
}

interface BlobLike {
  get(k: string, o: { type: 'text'; consistency: 'strong' }): Promise<string | null | undefined>;
  set(k: string, v: string): Promise<unknown>;
  list?(o: { consistency: 'strong' }): Promise<{ blobs: { key: string }[] }>;
}

/** Adapter for an `@edgeone/pages-blob` store (getStore(name)). Values are stored as strings. */
export function blobStoreAdapter(blob: BlobLike): Store {
  return {
    async get(k) {
      const v = await blob.get(k, { type: 'text', consistency: 'strong' });
      if (v === null || v === undefined) return null;
      return JSON.parse(v);
    },
    async put(k, v) { await blob.set(k, JSON.stringify(v)); },
    // The SDK lists keys without sizes; the ledger holds a few small JSON values, so read them.
    async list() {
      if (typeof blob.list !== 'function') throw new Error('blob list unsupported');
      const { blobs } = await blob.list({ consistency: 'strong' });
      const out: StoredEntry[] = [];
      for (const { key } of blobs) {
        const v = await blob.get(key, { type: 'text', consistency: 'strong' });
        out.push({ key, bytes: utf8Bytes(key) + utf8Bytes(v ?? '') });
      }
      return out;
    },
  };
}

export interface Ticket { key: string; reserved: number; settled: boolean }
export type ReserveResult = { ok: true; ticket: Ticket } | { ok: false; reason: 'budget_exhausted' | 'ledger_unavailable' };

export interface Budget {
  limitFor(provider: string, model?: string): number;
  used(provider: string, model: string, now?: number): Promise<number>;
  reserve(provider: string, model: string, tokens: number, now?: number): Promise<ReserveResult>;
  settle(ticket: Ticket | null | undefined, actual: number | null | undefined): Promise<void>;
}

export function createBudget({ store, policy, evidence }: { store: Store | null; policy: unknown; evidence: unknown }): Budget {
  const limitFor = (provider: string, model?: string) => budgetLimit(policy, evidence, provider, model);
  return {
    limitFor,
    async used(provider, model, now = Date.now()) {
      if (!store) throw new Error('ledger_unavailable');
      const v = await store.get(ledgerKey(policy, provider, model, now));
      return v === null ? 0 : Number(v);
    },
    async reserve(provider, model, tokens, now = Date.now()) {
      if (!store) return { ok: false, reason: 'ledger_unavailable' };
      const limit = limitFor(provider, model);
      const key = ledgerKey(policy, provider, model, now);
      try {
        const d = reserveDecision(limit, key, limit > 0 ? await store.get(key) : null, tokens);
        if (!d.ok) return d;
        await store.put(key, d.new_used);
        return { ok: true, ticket: { key, reserved: tokens, settled: false } };
      } catch {
        return { ok: false, reason: 'ledger_unavailable' };
      }
    },
    /** Replace the reservation with the actual usage when known. Failures keep the (larger) reservation. */
    async settle(ticket, actual) {
      if (!ticket || ticket.settled || !store) return;
      ticket.settled = true;
      if (!Number.isFinite(actual) || (actual as number) < 0 || actual === ticket.reserved) return;
      try {
        const next = settleValue(await store.get(ticket.key), ticket.reserved, actual as number);
        if (next !== null) await store.put(ticket.key, next);
      } catch { /* keep reservation: conservative */ }
    },
  };
}

/** Returns true when disabled OR when the state cannot be read (fail closed). */
export async function isDisabled(store: Store | null, provider: string, model?: string | null): Promise<boolean> {
  if (!store) return true;
  try {
    if (await store.get(disableKey(provider))) return true;
    if (model && (await store.get(disableKey(provider, model)))) return true;
    return false;
  } catch {
    return true;
  }
}

export async function setDisabled(store: Store | null, provider: string, model: string | null, reason: string, now = Date.now()): Promise<boolean> {
  if (!store) return false;
  try {
    await store.put(disableKey(provider, model), { reason, at: new Date(now).toISOString() });
    return true;
  } catch {
    return false;
  }
}
