// Shared adapter for OpenAI-compatible /chat/completions upstreams. Error classification and
// error-code extraction run in the Rust core (crates/zc-core/src/classify.rs).
import { classify, extractErrorCode } from '../src/core.ts';
import type { ChatResult, FetchLike, Provider } from './types.ts';

export { extractErrorCode };

export function createOpenAICompatProvider({ name, baseUrl, apiKey, fetchImpl = globalThis.fetch, timeoutMs = 110_000 }:
  { name: string; baseUrl?: string; apiKey?: string; fetchImpl?: FetchLike; timeoutMs?: number }): Provider {
  return {
    name,
    configured: Boolean(baseUrl && apiKey),
    async chat({ upstream, body, signal }): Promise<ChatResult> {
      if (!baseUrl || !apiKey) return { ok: false, kind: 'auth', status: 0, code: 'not_configured', disable: null };
      const signals = [AbortSignal.timeout(timeoutMs)];
      if (signal) signals.push(signal);
      let res: Response;
      try {
        res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ ...body, model: upstream }),
          signal: AbortSignal.any(signals),
        });
      } catch {
        return { ok: false, kind: 'unavailable', status: 0, code: 'network_error' };
      }
      if (res.ok) {
        if (body.stream) {
          if (!res.body) return { ok: false, kind: 'unavailable', status: res.status, code: 'empty_stream' };
          return { ok: true, status: res.status, stream: res.body };
        }
        try {
          return { ok: true, status: res.status, json: await res.json() };
        } catch {
          return { ok: false, kind: 'unavailable', status: res.status, code: 'bad_upstream_json' };
        }
      }
      let errBody: unknown = null;
      try { errBody = await res.json(); } catch { /* non-JSON error */ }
      const f = classify(name, res.status, extractErrorCode(errBody));
      return { ok: false, status: res.status, kind: f.kind, code: f.code, disable: f.disable };
    },
  };
}
