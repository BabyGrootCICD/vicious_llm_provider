// Bearer-token auth. GATEWAY_TOKEN_SHA256 holds a comma-separated list of hex SHA-256 digests
// of accepted tokens, so plaintext tokens are never stored server-side. Hashing, header parsing
// and the constant-time comparison run in the Rust core.
import { authenticateHeader, parseTokenHashes, sha256Hex } from './core.ts';

export { parseTokenHashes, sha256Hex };

/** id = first 12 hex chars of the token hash (safe to log). */
export async function authenticate(request: Request, hashes: string[]): Promise<{ ok: true; id: string } | { ok: false }> {
  const id = authenticateHeader(request.headers.get('authorization'), hashes);
  return id ? { ok: true, id } : { ok: false };
}

export interface RateLimiter { allow(id: string, now?: number): boolean }

/** Fixed-window per-token rate limiter (per instance). */
export function createRateLimiter(perMinute: number): RateLimiter {
  const windows = new Map<string, { minute: number; count: number }>();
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
