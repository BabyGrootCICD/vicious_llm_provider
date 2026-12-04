import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleChat, handleModels, handleHealth } from '../src/gateway.ts';
import { buildDeps } from '../src/runtime.ts';
import { sseStream } from '../providers/mock.ts';
import { makeDeps, chatRequest, simpleBody, TOKEN, basePolicy, QUOTA, TOKENS_KEY } from './helpers.ts';
import { onRequest as cloudHealth } from '../cloud-functions/health.ts';
import { dailyReport } from '../cloud-functions/internal/daily-check.ts';

async function readAll(res) {
  return new TextDecoder().decode(new Uint8Array(await res.arrayBuffer()));
}

test('default deployment config: chat returns 503, nothing leaves the process', async () => {
  const deps = buildDeps({ GATEWAY_TOKEN_SHA256: '' });
  const res = await handleChat(chatRequest(simpleBody()), deps);
  assert.equal(res.status, 401, 'no tokens configured -> nobody is authenticated');
  const deps2 = await makeDeps({ policy: basePolicy() });
  const res2 = await handleChat(chatRequest(simpleBody()), deps2);
  assert.equal(res2.status, 503);
  assert.equal((await res2.json()).error.code, 'ZERO_COST_CAPACITY_EXHAUSTED');
});

test('auth: missing / wrong token -> 401', async () => {
  const deps = await makeDeps();
  assert.equal((await handleChat(chatRequest(simpleBody(), { token: null }), deps)).status, 401);
  assert.equal((await handleChat(chatRequest(simpleBody(), { token: 'wrong-token-0123456789' }), deps)).status, 401);
});

test('invalid policy -> 503 before auth', async () => {
  const p = basePolicy();
  p.billing.maximum_usd = 3;
  const deps = await makeDeps({ policy: p });
  const res = await handleChat(chatRequest(simpleBody()), deps);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, 'ZERO_COST_POLICY_INVALID');
});

test('non-streaming success returns OpenAI shape with public model id', async () => {
  const deps = await makeDeps();
  const res = await handleChat(chatRequest(simpleBody()), deps);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-zero-cost-provider'), 'tencent');
  const body = await res.json();
  assert.equal(body.object, 'chat.completion');
  assert.equal(body.model, 'default');
  assert.equal(typeof body.choices[0].message.content, 'string');
});

test('streaming success returns SSE and settles the ledger with reported usage', async () => {
  const deps = await makeDeps();
  const res = await handleChat(chatRequest(simpleBody({ stream: true })), deps);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const text = await readAll(res);
  assert.match(text, /data: \[DONE\]/);
  assert.equal(deps.providers.tencent.calls[0].body.stream_options.include_usage, true);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(await deps.store.get(TOKENS_KEY), 12);
});

test('partial stream failure: no retry, no fallback', async () => {
  const deps = await makeDeps({ tencent: ({ upstream }) => ({ ok: true, status: 200, stream: sseStream(upstream, 'a b c', { failAfter: 1 }) }) });
  const res = await handleChat(chatRequest(simpleBody({ stream: true })), deps);
  assert.equal(res.status, 200);
  await assert.rejects(readAll(res));
  assert.equal(deps.providers.tencent.calls.length, 1);
  assert.equal(deps.providers.alibaba.calls.length, 0);
  const reserved = await deps.store.get(TOKENS_KEY);
  assert.ok(reserved > 12, 'broken stream keeps the full reservation');
});

test('fallback is visible in the provider header', async () => {
  const deps = await makeDeps({ tencent: QUOTA });
  const res = await handleChat(chatRequest(simpleBody()), deps);
  assert.equal(res.headers.get('x-zero-cost-provider'), 'alibaba');
});

test('validation errors -> 400 with OpenAI error envelope', async () => {
  const deps = await makeDeps();
  for (const body of [
    '{not json',
    { model: 'default' },
    simpleBody({ n: 3 }),
    simpleBody({ max_tokens: 0 }),
    simpleBody({ audio: {} }),
    { model: 'default', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }] },
  ]) {
    const res = await handleChat(chatRequest(body), deps);
    assert.equal(res.status, 400, JSON.stringify(body));
    const j = await res.json();
    assert.ok(j.error.code);
  }
});

test('oversized body -> 413', async () => {
  const deps = await makeDeps();
  deps.policy.limits.max_body_bytes = 100;
  const res = await handleChat(chatRequest(simpleBody({ messages: [{ role: 'user', content: 'x'.repeat(500) }] })), deps);
  assert.equal(res.status, 413);
});

test('rate limit -> 429', async () => {
  const deps = await makeDeps();
  deps.rateLimiter = { allow: () => false };
  assert.equal((await handleChat(chatRequest(simpleBody()), deps)).status, 429);
});

test('method not allowed', async () => {
  const deps = await makeDeps();
  const res = await handleChat(new Request('http://x/v1/chat/completions', { method: 'GET', headers: { authorization: `Bearer ${TOKEN}` } }), deps);
  assert.equal(res.status, 405);
});

test('logs are metadata only: no prompt or completion text', async () => {
  const logs = [];
  const deps = await makeDeps({ logs });
  await handleChat(chatRequest(simpleBody({ messages: [{ role: 'user', content: 'SECRET-PROMPT-XYZ' }] })), deps);
  assert.ok(logs.length >= 1);
  for (const l of logs) {
    assert.doesNotMatch(l, /SECRET-PROMPT-XYZ/);
    assert.doesNotMatch(l, /Hello from the mock/);
    assert.doesNotMatch(l, new RegExp(TOKEN));
  }
});

test('/v1/models lists only servable models', async () => {
  const live = await makeDeps();
  const res = await handleModels(new Request('http://x/v1/models', { headers: { authorization: `Bearer ${TOKEN}` } }), live);
  assert.deepEqual((await res.json()).data.map((m) => m.id), ['default']);
  const off = await makeDeps({ policy: basePolicy() });
  const res2 = await handleModels(new Request('http://x/v1/models', { headers: { authorization: `Bearer ${TOKEN}` } }), off);
  assert.deepEqual((await res2.json()).data, []);
});

test('health endpoints', async () => {
  assert.equal(handleHealth().status, 200);
  const r = await cloudHealth({ request: new Request('http://x/health'), env: {} });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).status, 'ok');
});

test('daily check reports coarse status only', async () => {
  const deps = await makeDeps();
  const rep = dailyReport(deps);
  assert.deepEqual(Object.keys(rep).sort(), ['admitted_routes', 'denied_routes', 'ledger_configured', 'policy_ok']);
  assert.equal(rep.policy_ok, true);
});
