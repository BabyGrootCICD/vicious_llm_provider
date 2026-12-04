// Local OpenAI-compatible mock gateway on 127.0.0.1:8787. Runs the real TypeScript gateway and
// the Rust decision core (WebAssembly) with static mock providers only: no cloud credentials,
// no outbound network calls, no cost.
//   export MOCK_GATEWAY_TOKEN="$(openssl rand -hex 24)"; npm run dev
import http from 'node:http';
import { buildDeps } from '../src/runtime.ts';
import { handleChat, handleModels, handleHealth, handleUsage, handleRenewalCheck } from '../src/gateway.ts';
import { sha256Hex } from '../src/auth.ts';
import { MemoryStore } from '../src/budget.ts';
import { createMockProvider } from '../providers/mock.ts';
import type { ChatResult } from '../providers/types.ts';
import { toWebRequest, sendWebResponse } from './node-adapter.ts';
import policyJson from '../config/policy.json' with { type: 'json' };

const token = process.env.MOCK_GATEWAY_TOKEN;
if (!token || token.length < 16) {
  console.error('Set MOCK_GATEWAY_TOKEN (>=16 chars), e.g. export MOCK_GATEWAY_TOKEN="$(openssl rand -hex 24)"');
  process.exit(1);
}
const port = Number(process.env.PORT ?? 8787);
const now = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

// Mock-only policy + evidence so the routing path is exercised end to end. Never used in deployment.
const policy = structuredClone(policyJson) as any;
policy.providers.tencent.enabled = true;
policy.providers.tencent.allowed_models = ['mock-tencent-model'];
policy.providers.alibaba.enabled = true;
policy.providers.alibaba.allowed_models = ['mock-alibaba-model'];
const registry = {
  models: [{
    id: 'mock-model',
    capabilities: { chat: true, stream: true, tools: false, json: false },
    routes: [
      { provider: 'tencent', upstream: 'mock-tencent-model' },
      { provider: 'alibaba', upstream: 'mock-alibaba-model' },
    ],
  }],
};
const evidence = {
  schema_version: 1,
  tencent: { plan: 'free', payment_method_bound: false, auto_renew: false, verified_at: iso(now), pricing_verified_at: iso(now), operator: 'local-mock' },
  alibaba: {
    dedicated_account: true, arrears: false, region: 'ap-southeast-1', verified_at: iso(now), operator: 'local-mock',
    models: [{
      model: 'mock-alibaba-model', region: 'ap-southeast-1', free_quota_only: true,
      free_quota_only_enabled_at: iso(now - 2 * 3600e3), free_tokens: 1_000_000, expires_at: iso(now + 30 * 86400e3),
      key_scope: 'custom', key_models: ['mock-alibaba-model'], screenshot_sha256: 'a'.repeat(64), verified_at: iso(now),
    }],
  },
};

// MOCK_PRIMARY=exhausted simulates the Tencent free quota running out, to exercise fallback.
const primaryScript: ChatResult | null = process.env.MOCK_PRIMARY === 'exhausted'
  ? { ok: false, kind: 'quota_exhausted', status: 429, code: 'mock_quota' }
  : null;

const deps = buildDeps({ TENCENT_LIVE: '1', ALIBABA_LIVE: '1' }, {
  policy, registry, evidence,
  store: new MemoryStore(),
  tokenHashes: [sha256Hex(token)],
  providers: { tencent: createMockProvider('tencent', primaryScript), alibaba: createMockProvider('alibaba') },
});

const server = http.createServer(async (req, res) => {
  try {
    const request = toWebRequest(req, `http://127.0.0.1:${port}`);
    const p = new URL(request.url).pathname;
    let response: Response;
    if (p === '/health') response = handleHealth();
    else if (p === '/v1/models') response = await handleModels(request, deps);
    else if (p === '/v1/chat/completions') response = await handleChat(request, deps);
    else if (p === '/v1/usage') response = await handleUsage(request, deps);
    else if (p === '/v1/renewal-check') response = await handleRenewalCheck(request, deps);
    else response = new Response(JSON.stringify({ error: { message: 'Not found', type: 'invalid_request_error', code: 'not_found' } }), { status: 404, headers: { 'content-type': 'application/json' } });
    await sendWebResponse(res, response);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'internal error', type: 'server_error', code: 'internal' } }));
  }
});
server.listen(port, '127.0.0.1', () => {
  console.log(`Mock gateway (no real inference) at http://127.0.0.1:${port}/v1  model=mock-model  primary=${primaryScript ? 'exhausted' : 'ok'}`);
});
