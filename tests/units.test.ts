import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authenticate, parseTokenHashes, sha256Hex, createRateLimiter } from '../src/auth.ts';
import { createBudget, MemoryStore, estimateTokens, blobStoreAdapter } from '../src/budget.ts';
import { validateChatRequest } from '../src/core.ts';
import { meterSse, readJsonBody } from '../src/http.ts';
import { sseStream } from '../providers/mock.ts';
import { livePolicy, validEvidence, basePolicy, NOW } from './helpers.ts';
import { fileStore, isUnreachable, localFallbackPolicy } from '../clients/failover-proxy.ts';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const req = (auth) => new Request('http://x', { headers: auth ? { authorization: auth } : {} });

test('auth accepts only configured token hashes', async () => {
  const tok = 'a-very-long-test-token-123';
  const hashes = parseTokenHashes(`${await sha256Hex(tok)}, not-a-hash`);
  assert.equal(hashes.length, 1);
  assert.equal((await authenticate(req(`Bearer ${tok}`), hashes)).ok, true);
  assert.equal((await authenticate(req('Bearer other-token-xxxxxxxx'), hashes)).ok, false);
  assert.equal((await authenticate(req(`Basic ${tok}`), hashes)).ok, false);
  assert.equal((await authenticate(req('Bearer short'), hashes)).ok, false);
  assert.equal((await authenticate(req(`Bearer ${tok}`), [])).ok, false);
});

test('rate limiter: fixed window per caller', () => {
  const rl = createRateLimiter(2);
  assert.ok(rl.allow('a', 0));
  assert.ok(rl.allow('a', 1));
  assert.ok(!rl.allow('a', 2));
  assert.ok(rl.allow('b', 2));
  assert.ok(rl.allow('a', 60_000));
});

test('budget caps at 80% of documented free quota', async () => {
  const b = createBudget({ store: new MemoryStore(), policy: livePolicy(), evidence: validEvidence() });
  assert.equal(b.limitFor('tencent'), 400_000);
  assert.equal(b.limitFor('alibaba', 'qwen-test'), 800_000);
  assert.equal(b.limitFor('alibaba', 'unknown'), 0);
  assert.equal((await b.reserve('tencent', 'm', 400_001)).reason, 'budget_exhausted');
  assert.equal((await b.reserve('alibaba', 'unknown', 1)).reason, 'budget_exhausted');
  assert.equal((await b.reserve('tencent', 'm', 10)).ok, true);
});

test('budget: no store / corrupt ledger -> ledger_unavailable', async () => {
  const p = livePolicy();
  assert.equal((await createBudget({ store: null, policy: p }).reserve('tencent', 'm', 1)).reason, 'ledger_unavailable');
  const s = new MemoryStore();
  await s.put('budget/tencent/model_tokens/2026-10-29', 'garbage');
  assert.equal((await createBudget({ store: s, policy: p }).reserve('tencent', 'm', 1, NOW)).reason, 'ledger_unavailable');
});

test('budget: tokens are counted per free-tier cycle (anchor day 29, 00:00 UTC)', async () => {
  const p = livePolicy();
  const s = new MemoryStore();
  const b = createBudget({ store: s, policy: p });
  await b.reserve('tencent', 'm', 5, Date.parse('2026-11-28T23:59:59Z'));
  await b.reserve('tencent', 'm', 7, Date.parse('2026-11-29T00:00:00Z'));
  assert.equal(await s.get('budget/tencent/model_tokens/2026-10-29'), 5);
  assert.equal(await s.get('budget/tencent/model_tokens/2026-11-29'), 7);
});

test('blob adapter maps to @edgeone/pages-blob get/set', async () => {
  const m = new Map();
  const fake = { async get(k, o) { assert.equal(o.consistency, 'strong'); return m.get(k) ?? null; }, async set(k, v) { m.set(k, v); } };
  const s = blobStoreAdapter(fake);
  assert.equal(await s.get('k'), null);
  await s.put('k', 42);
  assert.equal(await s.get('k'), 42);
});

test('estimateTokens includes full output allowance', () => {
  assert.equal(estimateTokens({ messages: [], max_tokens: 100 }), 102);
  assert.ok(estimateTokens({ messages: [{ role: 'user', content: 'x'.repeat(300) }], max_tokens: 10 }) > 100);
});

test('validation normalises the upstream body', () => {
  const limits = basePolicy().limits;
  const v = validateChatRequest({ model: 'm', messages: [{ role: 'user', content: 'x' }], stream: true, user: 'pii', n: 1 }, limits);
  assert.ok(v.ok);
  assert.equal(v.value.user, undefined);
  assert.equal(v.value.n, undefined);
  assert.equal(v.value.max_tokens, limits.max_output_tokens);
  assert.deepEqual(v.value.stream_options, { include_usage: true });
  assert.deepEqual(v.needs, ['stream']);
  const j = validateChatRequest({ model: 'm', messages: [{ role: 'user', content: 'x' }], response_format: { type: 'json_object' } }, limits);
  assert.deepEqual(j.needs, ['json']);
  const tc = validateChatRequest({ model: 'm', messages: [{ role: 'assistant', content: null, tool_calls: [] }] }, limits);
  assert.ok(tc.ok);
});

test('meterSse passes bytes through and reports usage once', async () => {
  let reported = [];
  const s = meterSse(sseStream('m', 'a b', { total_tokens: 33 }), (t) => reported.push(t));
  const text = await new Response(s).text();
  assert.match(text, /\[DONE\]/);
  assert.deepEqual(reported, [33]);
});

test('readJsonBody enforces byte limit even without content-length', async () => {
  const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('x'.repeat(50))); c.close(); } });
  const r = await readJsonBody(new Request('http://x', { method: 'POST', body, duplex: 'half' }), 10);
  assert.equal(r.status, 413);
});

test('failover proxy: only unreachable gateway allows local fallback', () => {
  assert.ok(isUnreachable(0));
  assert.ok(isUnreachable(502));
  assert.ok(isUnreachable(504));
  for (const s of [200, 400, 401, 429, 503]) assert.ok(!isUnreachable(s), String(s));
  const p = localFallbackPolicy(livePolicy());
  assert.equal(p.providers.tencent.enabled, false);
});

test('failover proxy file ledger round-trips and fails closed on corruption', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zc-'));
  const f = path.join(dir, 'ledger.json');
  const s = fileStore(f);
  await s.put('a', 1);
  assert.equal(await fileStore(f).get('a'), 1);
  await writeFile(path.join(dir, 'bad.json'), '{corrupt');
  await assert.rejects(fileStore(path.join(dir, 'bad.json')).get('a'));
});

test('readJsonBody accepts string / Buffer / ArrayBuffer stream chunks and non-stream bodies', async () => {
  const { readJsonBody } = await import('../src/http.ts');
  const streamOf = (chunks) => ({ headers: new Headers(), body: new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(x); c.close(); } }) });
  for (const chunks of [['{"a":', '1}'], [Buffer.from('{"a":1}')], [new TextEncoder().encode('{"a":1}').buffer]]) {
    assert.deepEqual(await readJsonBody(streamOf(chunks), 100), { ok: true, value: { a: 1 } });
  }
  assert.equal((await readJsonBody(streamOf(['x'.repeat(200)]), 100)).status, 413);
  const nonStream = { headers: new Headers(), body: 'opaque', arrayBuffer: async () => new TextEncoder().encode('{"b":2}').buffer };
  assert.deepEqual(await readJsonBody(nonStream, 100), { ok: true, value: { b: 2 } });
  const broken = { headers: new Headers(), body: { getReader() { throw new Error('boom'); } } };
  assert.equal((await readJsonBody(broken, 100)).code, 'invalid_body');
});

test('handleChat turns an unexpected exception into a JSON 500, never a crash', async () => {
  const { handleChat } = await import('../src/gateway.ts');
  const { makeDeps, chatRequest, simpleBody } = await import('./helpers.ts');
  const deps = await makeDeps();
  deps.logSink = () => {};
  // Throw after metering (which serialises the policy and would fail closed with 503 instead).
  deps.registry = new Proxy(deps.registry, { get(t, k) { if (k === 'toJSON') throw new RangeError('kaboom'); return t[k]; } });
  const res = await handleChat(chatRequest(simpleBody()), deps);
  assert.equal(res.status, 500);
  const j = await res.json();
  assert.equal(j.error.code, 'gateway_internal_error');
  assert.match(j.error.message, /RangeError: kaboom/);
});

test('agent-style requests: big max_tokens is clamped, metadata/store dropped', async () => {
  const { validateChatRequest } = await import('../src/core.ts');
  const limits = basePolicy().limits;
  const v = validateChatRequest({ model: 'm', messages: [{ role: 'user', content: 'x' }], max_tokens: 32000, metadata: { a: 1 }, store: false }, limits);
  assert.equal(v.ok, true);
  assert.equal(v.value.max_tokens, limits.max_output_tokens);
  assert.equal('metadata' in v.value, false);
  assert.equal('store' in v.value, false);
});

test('thinking defaults to disabled (saves reasoning tokens); client can opt in; bad value rejected', async () => {
  const { validateChatRequest } = await import('../src/core.ts');
  const limits = basePolicy().limits;
  const msg = [{ role: 'user', content: 'x' }];
  assert.deepEqual(validateChatRequest({ model: 'm', messages: msg }, limits).value.thinking, { type: 'disabled' });
  assert.deepEqual(validateChatRequest({ model: 'm', messages: msg, thinking: { type: 'enabled' } }, limits).value.thinking, { type: 'enabled' });
  assert.deepEqual(validateChatRequest({ model: 'm', messages: msg }, { ...limits, default_thinking: 'enabled' }).value.thinking, { type: 'enabled' });
  assert.equal(validateChatRequest({ model: 'm', messages: msg, thinking: { type: 'max' } }, limits).ok, false);
});
