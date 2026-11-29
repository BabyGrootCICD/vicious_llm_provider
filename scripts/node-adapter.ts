// Minimal node:http <-> Web Request/Response bridge for the local servers (mock gateway,
// failover proxy). They host the same TypeScript gateway code that runs on Makers.
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';

export function toWebRequest(req: IncomingMessage, base: string): Request {
  const url = new URL(req.url ?? '/', base);
  const method = req.method ?? 'GET';
  const hasBody = !['GET', 'HEAD'].includes(method);
  const controller = new AbortController();
  req.on('close', () => { if (!req.complete) controller.abort(); });
  const headers: [string, string][] = Object.entries(req.headers).flatMap(([k, v]) =>
    v === undefined ? [] : Array.isArray(v) ? v.map((x): [string, string] => [k, x]) : [[k, v] as [string, string]]);
  return new Request(url, {
    method,
    headers,
    body: hasBody ? (Readable.toWeb(req) as unknown as ReadableStream) : undefined,
    // @ts-expect-error -- Node's fetch needs duplex for streamed request bodies.
    duplex: hasBody ? 'half' : undefined,
    signal: controller.signal,
  });
}

export async function sendWebResponse(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) { res.end(); return; }
  const reader = response.body.getReader();
  res.on('close', () => { reader.cancel().catch(() => {}); });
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
