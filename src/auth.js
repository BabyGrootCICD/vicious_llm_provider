// Bearer-token auth. The env var GATEWAY_TOKEN_SHA256 holds a comma-separated list of
// hex SHA-256 digests of accepted tokens, so plaintext tokens are never stored server-side.
// Uses Web Crypto so it also runs in Edge Functions.

const enc = new TextEncoder();

export async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function parseTokenHashes(raw) {
  return String(raw ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => /^[a-f0-9]{64}$/.test(s));
}

/** @returns {Promise<{ok:true, id:string}|{ok:false}>} id = first 12 hex chars of the token hash (safe to log). */
export async function authenticate(request, hashes) {
  if (!hashes.length) return { ok: false };
  const h = request.headers.get('authorization') ?? '';
  const m = /^Bearer\s+(\S{16,512})$/.exec(h);
  if (!m) return { ok: false };
  const digest = await sha256Hex(m[1]);
  let match = false;
  for (const candidate of hashes) match = constantTimeEqual(digest, candidate) || match; // no early exit
  return match ? { ok: true, id: digest.slice(0, 12) } : { ok: false };
}

/** Fixed-window per-token rate limiter (per instance). */
export function createRateLimiter(perMinute) {
  const windows = new Map();
  return {
    allow(id, now = Date.now()) {
      const minute = Math.floor(now / 60000);
      const w = windows.get(id);
      if (!w || w.minute !== minute) { windows.set(id, { minute, count: 1 }); return true; }
      if (w.count >= perMinute) return false;
      w.count += 1;
      return true;
    },
  };
}
