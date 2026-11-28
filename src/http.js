// HTTP helpers using only Web-standard APIs (Request/Response/streams), so they run
// in Makers Cloud Functions, Edge Functions, and Node 22 alike.

export function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

/** OpenAI-style error envelope. */
export function errorResponse(status, code, message, type = 'invalid_request_error', headers = {}) {
  return json(status, { error: { message, type, code, param: null } }, headers);
}

export const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-store',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

export function sseEvent(data) {
  return `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
}

/** Read a JSON body with a hard byte limit. Returns {ok, value} or {ok:false, status, code, message}. */
function toBytes(v) {
  if (v instanceof Uint8Array) return v;
  if (typeof v === 'string') return new TextEncoder().encode(v);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  throw new TypeError('unsupported body chunk');
}

export async function readJsonBody(request, maxBytes) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, status: 413, code: 'body_too_large', message: `Request body exceeds ${maxBytes} bytes` };
  }
  if (!request.body) return { ok: false, status: 400, code: 'invalid_json', message: 'Request body is required' };
  const tooLarge = { ok: false, status: 413, code: 'body_too_large', message: `Request body exceeds ${maxBytes} bytes` };
  let buf;
  try {
    if (typeof request.body.getReader === 'function') {
      // Web ReadableStream. Platforms differ in chunk type (Uint8Array, Buffer, ArrayBuffer, string).
      const reader = request.body.getReader();
      const chunks = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const bytes = toBytes(value);
        size += bytes.byteLength;
        if (size > maxBytes) { await reader.cancel().catch(() => {}); return tooLarge; }
        chunks.push(bytes);
      }
      buf = new Uint8Array(size);
      let off = 0;
      for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
    } else {
      // Non-stream body (string / Buffer / Node stream): let the Request implementation read it.
      buf = new Uint8Array(await request.arrayBuffer());
      if (buf.byteLength > maxBytes) return tooLarge;
    }
  } catch {
    return { ok: false, status: 400, code: 'invalid_body', message: 'Request body could not be read' };
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(buf)) };
  } catch {
    return { ok: false, status: 400, code: 'invalid_json', message: 'Request body is not valid JSON' };
  }
}

/**
 * Pass an upstream SSE byte stream through unchanged while watching for a `usage` object.
 * `onEnd(totalTokensOrNull)` runs exactly once when the stream finishes, errors, or is cancelled.
 */
export function meterSse(upstream, onEnd) {
  const decoder = new TextDecoder();
  let buffer = '';
  let total = null;
  let ended = false;
  const finish = () => { if (!ended) { ended = true; Promise.resolve(onEnd(total)).catch(() => {}); } };
  const scan = (text) => {
    buffer += text;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]' || !payload.includes('"usage"')) continue;
      try {
        const t = JSON.parse(payload)?.usage?.total_tokens;
        if (Number.isFinite(t)) total = t;
      } catch { /* ignore non-JSON lines */ }
    }
  };
  const reader = upstream.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) { finish(); controller.close(); return; }
        scan(decoder.decode(value, { stream: true }));
        controller.enqueue(value);
      } catch (e) {
        finish();
        controller.error(e);
      }
    },
    cancel(reason) { finish(); return reader.cancel(reason); },
  });
}
