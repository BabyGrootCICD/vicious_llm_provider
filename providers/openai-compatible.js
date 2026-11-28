// Shared adapter for OpenAI-compatible /chat/completions upstreams.
//
// Every call resolves to one of:
//   { ok: true, status, json }                    non-streaming success
//   { ok: true, status, stream }                  streaming success (raw SSE bytes)
//   { ok: false, kind, status, code, disable? }   classified failure
// kind ∈ quota_exhausted | unavailable | billing | auth | client_error
// disable ∈ 'model' | 'provider' (persisted kill switch)

export function extractErrorCode(body) {
  if (!body || typeof body !== 'object') return null;
  const c = body.error?.code ?? body.code ?? body.error?.type ?? null;
  return c === null || c === undefined ? null : String(c);
}

export function createOpenAICompatProvider({ name, baseUrl, apiKey, classify, fetchImpl = globalThis.fetch, timeoutMs = 110_000 }) {
  return {
    name,
    configured: Boolean(baseUrl && apiKey),
    async chat({ upstream, body, signal }) {
      if (!baseUrl || !apiKey) return { ok: false, kind: 'auth', status: 0, code: 'not_configured', disable: null };
      const signals = [AbortSignal.timeout(timeoutMs)];
      if (signal) signals.push(signal);
      let res;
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
      let errBody = null;
      try { errBody = await res.json(); } catch { /* non-JSON error */ }
      return { ok: false, status: res.status, ...classify(res.status, extractErrorCode(errBody)) };
    },
  };
}
