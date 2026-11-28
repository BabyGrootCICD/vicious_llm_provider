// Minimal node:http <-> Web Request/Response bridge for local servers.
import { Readable } from 'node:stream';

export function toWebRequest(req, base) {
  const url = new URL(req.url, base);
  const hasBody = !['GET', 'HEAD'].includes(req.method);
  const controller = new AbortController();
  req.on('close', () => { if (!req.complete) controller.abort(); });
  return new Request(url, {
    method: req.method,
    headers: Object.entries(req.headers).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]])),
    body: hasBody ? Readable.toWeb(req) : undefined,
    duplex: hasBody ? 'half' : undefined,
    signal: controller.signal,
  });
}

export async function sendWebResponse(res, response) {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) { res.end(); return; }
  const reader = response.body.getReader();
  res.on('close', () => reader.cancel().catch(() => {}));
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } catch {
    // upstream stream broke after headers were sent: close without retry (no partial-stream fallback)
  }
  res.end();
}
