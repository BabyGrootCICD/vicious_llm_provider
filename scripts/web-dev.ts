// Local preview of the private chat page (web/) without Cloudflare: builds and serves web/build, runs
// the real Pages proxy (web/lib/proxy.ts) on 127.0.0.1. The Access check is skipped because the
// host is localhost (DEV_SKIP_ACCESS only works there).
//
//   # against the local mock gateway (no real inference, no cost):
//   export MOCK_GATEWAY_TOKEN="$(openssl rand -hex 24)"; npm run dev &
//   GATEWAY_TOKEN=$MOCK_GATEWAY_TOKEN npm run web:dev          # http://127.0.0.1:8788
//
//   # against production (real tokens are spent):
//   GATEWAY_URL=https://zero-cost-serverless-llm.edgeone.dev GATEWAY_TOKEN="$(cat .ignore/gateway-client-token)" npm run web:dev
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { handleProxy } from '../web/lib/proxy.ts';
import { buildWeb } from './web-build.ts';
import { toWebRequest, sendWebResponse } from './node-adapter.ts';

const root = await buildWeb();
const port = Number(process.env.WEB_PORT ?? 8788);
const env = {
  GATEWAY_URL: process.env.GATEWAY_URL ?? 'http://127.0.0.1:8787',
  GATEWAY_TOKEN: process.env.GATEWAY_TOKEN,
  DEV_SKIP_ACCESS: '1',
};
if (!env.GATEWAY_TOKEN) {
  console.error('Set GATEWAY_TOKEN (the mock token, or the gateway client token).');
  process.exit(1);
}
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

http.createServer(async (req, res) => {
  try {
    const request = toWebRequest(req, `http://127.0.0.1:${port}`);
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return void (await sendWebResponse(res, await handleProxy(request, env)));
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const full = path.join(root, file);
    if (!full.startsWith(root + path.sep) || !TYPES[path.extname(full)]) { res.writeHead(404).end(); return; }
    const body = await readFile(full);
    res.writeHead(200, { 'content-type': TYPES[path.extname(full)], 'cache-control': 'no-store' }).end(body);
  } catch {
    if (!res.headersSent) res.writeHead(404);
    res.end();
  }
}).listen(port, '127.0.0.1', () => console.log(`Chat page at http://127.0.0.1:${port}  ->  gateway ${env.GATEWAY_URL}`));
