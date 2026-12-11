// Free-tier policy: every resource metered against limit x 0.8, pause on exhaustion, resume only
// through a renewal check once a new cycle has started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleChat, handleModels, handleUsage, handleRenewalCheck } from '../src/gateway.ts';
import { MemoryStore, blobStoreAdapter } from '../src/budget.ts';
import { makeDeps, chatRequest, simpleBody, TOKEN, EXEC_KEY, TOKENS_KEY } from './helpers.ts';

const get = (path, token = TOKEN) => new Request(`http://x${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
const post = (path, token = TOKEN) => new Request(`http://x${path}`, { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {} });
const usage = async (deps) => (await handleUsage(get('/v1/usage'), deps)).json();
const FLAG = 'disabled/free-tier';

test('every call counts one Cloud Function execution, even 401 and 405', async () => {
  const deps = await makeDeps();
  await handleChat(chatRequest(simpleBody()), deps);
  await handleChat(chatRequest(simpleBody(), { token: null }), deps);
  await handleChat(chatRequest(simpleBody(), { method: 'GET' }), deps);
  await handleModels(get('/v1/models', null), deps);
  assert.equal(await deps.store.get(EXEC_KEY), 4);
});

test('GET /v1/usage: auth required, all five resources with caps and metering notes', async () => {
  const deps = await makeDeps();
  assert.equal((await handleUsage(get('/v1/usage', null), deps)).status, 401);
  assert.equal((await handleUsage(post('/v1/usage'), deps)).status, 405);
  await handleChat(chatRequest(simpleBody()), deps);
  const u = await usage(deps);
  assert.deepEqual(Object.keys(u.resources).sort(), ['blob_bytes', 'cloud_executions', 'edge_executions', 'kv_bytes', 'model_tokens']);
  assert.equal(u.resources.model_tokens.cap, 400_000);
  assert.equal(u.resources.model_tokens.limit, 500_000);
  assert.equal(u.resources.model_tokens.used, 12);
  assert.equal(u.resources.cloud_executions.cap, 800_000);
  assert.ok(u.resources.cloud_executions.used >= 3);
  assert.equal(u.resources.edge_executions.used, 0);
  assert.equal(u.resources.kv_bytes.used, 0);
  assert.ok(u.resources.blob_bytes.used > 0);
  assert.match(u.resources.edge_executions.metering, /no Edge Functions/);
  assert.equal(u.cycle.start, '2026-10-29T00:00:00.000Z');
  assert.equal(u.cycle.next_reset, '2026-11-29T00:00:00.000Z');
  assert.equal(u.paused, null);
  assert.equal(u.policy_source, 'https://pages.edgeone.ai/document/limits-and-quotas');
});

test('cloud execution cap reached -> paused: chat 503, usage still reachable', async () => {
  const deps = await makeDeps();
  await deps.store.put(EXEC_KEY, 799_999);
  const res = await handleChat(chatRequest(simpleBody()), deps);
  assert.equal(res.status, 503);
  const err = (await res.json()).error;
  assert.equal(err.code, 'ZERO_COST_CAPACITY_EXHAUSTED');
  assert.match(err.message, /cloud_executions/);
  assert.equal(deps.providers.tencent.calls.length, 0);
  const u = await usage(deps);
  assert.equal(u.paused.resource, 'cloud_executions');
  assert.equal(u.resources.cloud_executions.exhausted, true);
});

test('token budget used up -> paused after the denial, even if a fallback served', async () => {
  const deps = await makeDeps();
  await deps.store.put(TOKENS_KEY, 399_000); // less than one 2048-token reply left
  const first = await handleChat(chatRequest(simpleBody()), deps);
  assert.equal(first.headers.get('x-zero-cost-provider'), 'alibaba');
  assert.equal((await deps.store.get(FLAG)).resource, 'model_tokens');
  const second = await handleChat(chatRequest(simpleBody()), deps);
  assert.equal(second.status, 503);
});

test('renewal check: refused in the same cycle, resumes in the next one', async () => {
  const deps = await makeDeps();
  await deps.store.put(TOKENS_KEY, 399_000);
  await handleChat(chatRequest(simpleBody()), deps);
  assert.ok(await deps.store.get(FLAG));

  assert.equal((await handleRenewalCheck(get('/v1/renewal-check'), deps)).status, 405);
  assert.equal((await handleRenewalCheck(post('/v1/renewal-check', null), deps)).status, 401);
  const early = await (await handleRenewalCheck(post('/v1/renewal-check'), deps)).json();
  assert.deepEqual([early.renewed, early.paused, early.reason], [false, true, 'cycle_not_renewed']);
  assert.equal(early.next_reset, '2026-11-29T00:00:00.000Z');

  deps.clock = () => Date.parse('2026-11-29T00:00:01Z');
  const ok = await (await handleRenewalCheck(post('/v1/renewal-check'), deps)).json();
  assert.deepEqual([ok.renewed, ok.paused, ok.reason], [true, false, 'renewed']);
  assert.equal(await deps.store.get(FLAG), null);
  assert.ok(await deps.store.get('renewals/2026-11-29'), 'renewal is recorded');
  assert.equal((await handleChat(chatRequest(simpleBody()), deps)).status, 200);

  const again = await (await handleRenewalCheck(post('/v1/renewal-check'), deps)).json();
  assert.equal(again.reason, 'not_paused');
});

test('unreadable ledger -> inference fails closed', async () => {
  const store = new MemoryStore();
  store.get = async () => { throw new Error('blob down'); };
  const deps = await makeDeps({ store });
  const res = await handleChat(chatRequest(simpleBody()), deps);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, 'ZERO_COST_BILLING_UNVERIFIED');
  assert.equal(deps.providers.tencent.calls.length, 0);
});

test('the old lifetime token counter is carried into the current cycle once', async () => {
  const store = new MemoryStore();
  await store.put('budget/tencent/lifetime', 1234);
  const deps = await makeDeps({ store });
  await handleModels(get('/v1/models'), deps);
  await handleModels(get('/v1/models'), deps);
  assert.equal(await store.get(TOKENS_KEY), 1234);
  assert.equal((await store.get('budget/tencent/lifetime-migrated')).carried_tokens, 1234);
});

test('blob adapter lists keys with byte sizes', async () => {
  const m = new Map([['a', '12'], ['bb', '"x"']]);
  const fake = {
    async get(k) { return m.get(k) ?? null; },
    async set(k, v) { m.set(k, v); },
    async list(o) { assert.equal(o.consistency, 'strong'); return { blobs: [...m.keys()].map((key) => ({ key })) }; },
  };
  const entries = await blobStoreAdapter(fake).list();
  assert.deepEqual(entries, [{ key: 'a', bytes: 3 }, { key: 'bb', bytes: 5 }]);
});
