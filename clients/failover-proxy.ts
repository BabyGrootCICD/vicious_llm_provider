// CLI-side availability failover. Agent CLIs point at http://127.0.0.1:8788/v1.
// Requests go to the deployed gateway first. ONLY when the gateway is unreachable
// (network error / timeout / 502 / 504) does the proxy call Alibaba directly, and it then
// applies exactly the same admission, budget and fail-closed rules as the gateway (the same
// TypeScript router and Rust decision core), with a local file ledger.
//
// It never falls back when the gateway answered with a decision (401/4xx, 503 exhaustion,
// 503 billing-unverified), and never after streamed bytes reached the client.
//
// Env: GATEWAY_URL, GATEWAY_TOKEN (forwarded), LOCAL_PROXY_TOKEN (what the CLI sends),
//      ALIBABA_BASE_URL, ALIBABA_API_KEY, ALIBABA_LIVE=1, PROVIDER_EVIDENCE_PATH,
//      LEDGER_PATH (default ~/.zero-cost-llm/ledger.json)
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { buildDeps } from '../src/runtime.ts';
import { handleChat, handleModels } from '../src/gateway.ts';
import { sha256Hex, authenticate } from '../src/auth.ts';
import type { Store } from '../src/budget.ts';
import { createAlibabaProvider } from '../providers/alibaba/model-studio.ts';
import { toWebRequest, sendWebResponse } from '../scripts/node-adapter.ts';
import policyJson from '../config/policy.json' with { type: 'json' };
import registryJson from '../config/model-registry.json' with { type: 'json' };

/** JSON-file ledger with atomic rename writes. Any read/parse failure => throws => fail closed. */
export function fileStore(file: string): Store {
  let cache: Record<string, unknown> | null = null;
  const load = async () => {
    if (cache) return cache;
    try { cache = JSON.parse(await readFile(file, 'utf8')); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') cache = {}; else throw e;
    }
    return cache as Record<string, unknown>;
  };
  return {
    async get(k) { const d = await load(); return k in d ? d[k] : null; },
    async put(k, v) {
      const d = await load();
      d[k] = v;
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(d), { mode: 0o600 });
      await rename(tmp, file);
    },
  };
}

/** Gateway unreachable? Only these outcomes allow local fallback. */
export function isUnreachable(status: number): boolean {
  return status === 0 || status === 502 || status === 504;
}

/** Local deps: Alibaba only (Tencent Makers Models is only reachable through the deployed project). */
export function localFallbackPolicy<T>(policy: T): T {
  const p = structuredClone(policy) as any;
  p.providers.tencent.enabled = false;
  return p;
}

async function forward(request: Request, gatewayUrl: string, gatewayToken: string, bodyText: string | undefined): Promise<Response | null> {
  const target = new URL(new URL(request.url).pathname, gatewayUrl);
  const headers = new Headers(request.headers);
  headers.set('authorization', `Bearer ${gatewayToken}`);
  headers.delete('host');
  headers.delete('content-length');
  try {
    return await fetch(target, { method: request.method, headers, body: bodyText, signal: AbortSignal.timeout(30000) });
  } catch {
    return null;
  }
}

async function main() {
  const { GATEWAY_URL, GATEWAY_TOKEN, LOCAL_PROXY_TOKEN } = process.env;
  if (!GATEWAY_URL || !GATEWAY_TOKEN || !LOCAL_PROXY_TOKEN || LOCAL_PROXY_TOKEN.length < 16) {
    console.error('Required: GATEWAY_URL, GATEWAY_TOKEN, LOCAL_PROXY_TOKEN (>=16 chars)');
    process.exit(1);
  }
  let evidence: unknown = null;
  if (process.env.PROVIDER_EVIDENCE_PATH) {
    try { evidence = JSON.parse(await readFile(process.env.PROVIDER_EVIDENCE_PATH, 'utf8')); } catch { evidence = null; }
  }
  const ledger = process.env.LEDGER_PATH ?? path.join(os.homedir(), '.zero-cost-llm', 'ledger.json');
  const env = { ALIBABA_LIVE: process.env.ALIBABA_LIVE };
  const deps = buildDeps(env, {
    policy: localFallbackPolicy(policyJson),
    registry: registryJson,
    evidence,
    store: fileStore(ledger),
    tokenHashes: [sha256Hex(LOCAL_PROXY_TOKEN)],
    providers: { alibaba: createAlibabaProvider(process.env) },
  });
  const port = Number(process.env.PORT ?? 8788);

  http.createServer(async (req, res) => {
    const request = toWebRequest(req, `http://127.0.0.1:${port}`);
    const p = new URL(request.url).pathname;
    if (p !== '/v1/chat/completions' && p !== '/v1/models') {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"code":"not_found"}}');
      return;
    }
    // Authenticate the local caller before forwarding anything.
    const local = await authenticate(request, deps.tokenHashes);
    if (!local.ok) { res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"code":"invalid_api_key"}}'); return; }

    const bodyText = request.method === 'POST' ? await request.text() : undefined;
    const upstream = await forward(request, GATEWAY_URL, GATEWAY_TOKEN, bodyText);
    if (upstream && !isUnreachable(upstream.status)) { await sendWebResponse(res, upstream); return; }

    console.error(`[failover-proxy] gateway unreachable (${upstream?.status ?? 'network'}); evaluating local Alibaba fallback`);
    const retry = new Request(request.url, { method: request.method, headers: request.headers, body: bodyText });
    const response = p === '/v1/models' ? await handleModels(retry, deps) : await handleChat(retry, deps);
    await sendWebResponse(res, response);
  }).listen(port, '127.0.0.1', () => console.log(`Failover proxy at http://127.0.0.1:${port}/v1 -> ${GATEWAY_URL}`));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
