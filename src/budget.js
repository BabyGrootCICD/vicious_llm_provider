// Gateway-side token ledger. It exists because Makers currently enforces free quotas
// "more leniently" and Alibaba has no API for reading remaining quota. We cap usage at
// policy.billing.budget_safety_ratio of the documented free quota. Any ledger error => deny.
//
// The ledger is not transactional (Blob has no compare-and-swap). We reserve the
// worst case (prompt estimate + max output tokens) before each call, and the 20% headroom
// absorbs races between concurrent instances.

export class MemoryStore {
  constructor() { this.m = new Map(); }
  async get(k) { return this.m.has(k) ? this.m.get(k) : null; }
  async put(k, v) { this.m.set(k, v); }
}

/** Adapter for an `@edgeone/pages-blob` store (getStore(name)). Values are stored as strings. */
export function blobStoreAdapter(blob) {
  return {
    async get(k) {
      const v = await blob.get(k, { type: 'text', consistency: 'strong' });
      if (v === null || v === undefined) return null;
      return JSON.parse(v);
    },
    async put(k, v) { await blob.set(k, JSON.stringify(v)); },
  };
}

function monthKey(now) {
  const d = new Date(now);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function createBudget({ store, policy, evidence }) {
  const ratio = policy?.billing?.budget_safety_ratio ?? 0;

  function limitFor(provider, model) {
    if (provider === 'tencent') {
      const q = policy?.providers?.tencent?.quota?.tokens ?? 0;
      return Math.floor(q * ratio);
    }
    if (provider === 'alibaba') {
      const m = evidence?.alibaba?.models?.find((x) => x.model === model);
      return m && Number.isInteger(m.free_tokens) ? Math.floor(m.free_tokens * ratio) : 0;
    }
    return 0;
  }

  function keyFor(provider, model, now) {
    if (provider === 'tencent') {
      return policy?.providers?.tencent?.quota?.renews ? `budget/tencent/${monthKey(now)}` : 'budget/tencent/lifetime';
    }
    return `budget/${provider}/${encodeURIComponent(model)}`;
  }

  return {
    limitFor,
    async used(provider, model, now = Date.now()) {
      if (!store) throw new Error('ledger_unavailable');
      const v = await store.get(keyFor(provider, model, now));
      return v === null ? 0 : Number(v);
    },
    /** @returns {Promise<{ok:true, ticket:object}|{ok:false, reason:'budget_exhausted'|'ledger_unavailable'}>} */
    async reserve(provider, model, tokens, now = Date.now()) {
      if (!store) return { ok: false, reason: 'ledger_unavailable' };
      const limit = limitFor(provider, model);
      if (!(limit > 0)) return { ok: false, reason: 'budget_exhausted' };
      const key = keyFor(provider, model, now);
      try {
        const raw = await store.get(key);
        const used = raw === null ? 0 : Number(raw);
        if (!Number.isFinite(used) || used < 0) return { ok: false, reason: 'ledger_unavailable' };
        if (used + tokens > limit) return { ok: false, reason: 'budget_exhausted' };
        await store.put(key, used + tokens);
        return { ok: true, ticket: { key, reserved: tokens, settled: false } };
      } catch {
        return { ok: false, reason: 'ledger_unavailable' };
      }
    },
    /** Replace the reservation with the actual usage when known. Failures keep the (larger) reservation. */
    async settle(ticket, actual) {
      if (!ticket || ticket.settled) return;
      ticket.settled = true;
      if (!Number.isFinite(actual) || actual < 0 || actual === ticket.reserved) return;
      try {
        const raw = await store.get(ticket.key);
        const used = raw === null ? 0 : Number(raw);
        if (!Number.isFinite(used)) return;
        await store.put(ticket.key, Math.max(0, used - ticket.reserved + actual));
      } catch { /* keep reservation: conservative */ }
    },
  };
}

// Persistent kill switches, e.g. after Alibaba returns AllocationQuota.FreeTierOnly.
export function disableKey(provider, model) {
  return model ? `disabled/${provider}/${encodeURIComponent(model)}` : `disabled/${provider}`;
}

/** Returns true when disabled OR when the state cannot be read (fail closed). */
export async function isDisabled(store, provider, model) {
  if (!store) return true;
  try {
    if (await store.get(disableKey(provider))) return true;
    if (model && (await store.get(disableKey(provider, model)))) return true;
    return false;
  } catch {
    return true;
  }
}

export async function setDisabled(store, provider, model, reason, now = Date.now()) {
  if (!store) return false;
  try {
    await store.put(disableKey(provider, model), { reason, at: new Date(now).toISOString() });
    return true;
  } catch {
    return false;
  }
}

/** Conservative token estimate: ~3 chars/token for the prompt plus the full output allowance. */
export function estimateTokens(body) {
  const prompt = JSON.stringify(body.messages ?? []).length + JSON.stringify(body.tools ?? []).length;
  const out = body.max_completion_tokens ?? body.max_tokens ?? 0;
  return Math.ceil(prompt / 3) + out;
}
