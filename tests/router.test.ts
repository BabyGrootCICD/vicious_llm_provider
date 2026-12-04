import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeChat, EXHAUSTED, BILLING_UNVERIFIED } from '../src/router.ts';
import { MemoryStore, isDisabled } from '../src/budget.ts';
import { createMockProvider, completion } from '../providers/mock.ts';
import { makeDeps, simpleBody, registry, validEvidence, basePolicy, QUOTA, NOW } from './helpers.ts';
import { validateChatRequest } from '../src/core.ts';

async function route(deps, body = simpleBody()) {
  const v = validateChatRequest(body, deps.policy.limits);
  assert.ok(v.ok, v.message);
  return routeChat({ body: v.value, needs: v.needs, deps, now: NOW });
}

test('shipped config: no provider admitted -> 503 exhaustion', async () => {
  const deps = await makeDeps({ policy: basePolicy() });
  const r = await route(deps);
  assert.equal(r.ok, false);
  assert.equal(r.status, 503);
  assert.equal(r.code, EXHAUSTED);
  assert.equal(deps.providers.tencent.calls.length, 0);
  assert.equal(deps.providers.alibaba.calls.length, 0);
});

test('primary serves when healthy', async () => {
  const deps = await makeDeps();
  const r = await route(deps);
  assert.equal(r.ok, true);
  assert.equal(r.provider, 'tencent');
  assert.equal(deps.providers.alibaba.calls.length, 0);
});

test('primary free quota exhausted -> Alibaba fallback when verified', async () => {
  const deps = await makeDeps({ tencent: QUOTA });
  const r = await route(deps);
  assert.equal(r.ok, true);
  assert.equal(r.provider, 'alibaba');
  assert.equal(deps.providers.alibaba.calls[0].upstream, 'qwen-test');
});

test('primary exhausted + Alibaba evidence missing -> 503, Alibaba never called', async () => {
  const ev = validEvidence();
  delete ev.alibaba;
  const deps = await makeDeps({ tencent: QUOTA, evidence: ev });
  const r = await route(deps);
  assert.equal(r.code, EXHAUSTED);
  assert.equal(deps.providers.alibaba.calls.length, 0);
});

test('primary exhausted + Alibaba quota expired -> 503', async () => {
  const ev = validEvidence();
  ev.alibaba.models[0].expires_at = new Date(NOW - 1000).toISOString();
  const deps = await makeDeps({ tencent: QUOTA, evidence: ev });
  assert.equal((await route(deps)).code, EXHAUSTED);
  assert.equal(deps.providers.alibaba.calls.length, 0);
});

test('model refusal does not switch providers', async () => {
  const refusal = { ok: true, status: 200, json: completion('@makers/test-model', "I can't help with that.", { finish_reason: 'content_filter' }) };
  const deps = await makeDeps({ tencent: refusal });
  const r = await route(deps);
  assert.equal(r.provider, 'tencent');
  assert.equal(r.result.json.choices[0].finish_reason, 'content_filter');
  assert.equal(deps.providers.alibaba.calls.length, 0);
});

test('billing error on primary -> fail closed, no fallback, provider disabled', async () => {
  const deps = await makeDeps({ tencent: { ok: false, kind: 'billing', status: 402, code: 'x', disable: 'provider' } });
  const r = await route(deps);
  assert.equal(r.status, 503);
  assert.equal(r.code, BILLING_UNVERIFIED);
  assert.equal(deps.providers.alibaba.calls.length, 0);
  assert.equal(await isDisabled(deps.store, 'tencent'), true);
});

test('Alibaba FreeTierOnly -> that model is disabled permanently', async () => {
  const deps = await makeDeps({
    tencent: QUOTA,
    alibaba: { ok: false, kind: 'quota_exhausted', status: 403, code: 'AllocationQuota.FreeTierOnly', disable: 'model' },
  });
  const r = await route(deps);
  assert.equal(r.code, EXHAUSTED);
  assert.equal(await isDisabled(deps.store, 'alibaba', 'qwen-test'), true);
  const again = await route(deps);
  assert.equal(again.code, EXHAUSTED);
  assert.equal(deps.providers.alibaba.calls.length, 1, 'disabled model is never called again');
});

test('ledger missing -> fail closed before any provider call', async () => {
  const deps = await makeDeps();
  deps.store = null;
  const r = await route(deps);
  assert.equal(r.code, BILLING_UNVERIFIED);
  assert.equal(deps.providers.tencent.calls.length, 0);
});

test('ledger unreadable -> fail closed', async () => {
  const broken = { async get() { throw new Error('io'); }, async put() { throw new Error('io'); } };
  const deps = await makeDeps({ store: broken });
  const r = await route(deps);
  assert.equal(r.status, 503);
  assert.equal(deps.providers.tencent.calls.length + deps.providers.alibaba.calls.length, 0);
});

test('budget at safety ratio -> provider skipped', async () => {
  const store = new MemoryStore();
  await store.put('budget/tencent/model_tokens/2026-10-29', 400_000); // 80% of 500k
  const deps = await makeDeps({ store });
  const r = await route(deps);
  assert.equal(r.provider, 'alibaba');
  assert.equal(deps.providers.tencent.calls.length, 0);
});

test('all budgets exhausted -> 503', async () => {
  const store = new MemoryStore();
  await store.put('budget/tencent/model_tokens/2026-10-29', 400_000);
  await store.put('budget/alibaba/qwen-test', 800_000);
  const deps = await makeDeps({ store });
  assert.equal((await route(deps)).code, EXHAUSTED);
});

test('unavailable -> one bounded retry, then fallback', async () => {
  const down = { ok: false, kind: 'unavailable', status: 503, code: 'x' };
  const deps = await makeDeps({ tencent: down });
  const r = await route(deps);
  assert.equal(r.provider, 'alibaba');
  assert.equal(deps.providers.tencent.calls.length, 2);
});

test('upstream client error is returned, no fallback', async () => {
  const deps = await makeDeps({ tencent: { ok: false, kind: 'client_error', status: 400, code: 'bad' } });
  const r = await route(deps);
  assert.equal(r.status, 400);
  assert.equal(deps.providers.alibaba.calls.length, 0);
});

test('capability mismatch: tools request skips routes without tools', async () => {
  const deps = await makeDeps({ reg: registry({ chat: true, stream: true, tools: false, json: false }) });
  const r = await route(deps, simpleBody({ tools: [{ type: 'function', function: { name: 'f', parameters: {} } }] }));
  assert.equal(r.code, EXHAUSTED);
  assert.equal(deps.providers.tencent.calls.length, 0);
});

test('unknown model -> 404', async () => {
  const deps = await makeDeps();
  const r = await route(deps, simpleBody({ model: 'nope' }));
  assert.equal(r.status, 404);
});

test('circuit breaker opens after repeated failures', async () => {
  const down = { ok: false, kind: 'unavailable', status: 500 };
  const deps = await makeDeps({ tencent: down, alibaba: down });
  await route(deps);
  await route(deps);
  const before = deps.providers.tencent.calls.length;
  await route(deps);
  assert.equal(deps.providers.tencent.calls.length, before, 'open breaker skips the provider');
});

test('successful call reserves tokens in the ledger', async () => {
  const deps = await makeDeps();
  const r = await route(deps);
  assert.ok(r.ticket.reserved > 0);
  assert.equal(await deps.store.get('budget/tencent/model_tokens/2026-10-29'), r.ticket.reserved);
  await deps.budget.settle(r.ticket, 12);
  assert.equal(await deps.store.get('budget/tencent/model_tokens/2026-10-29'), 12);
});

test('mock provider factory stays network-free', () => {
  assert.equal(typeof createMockProvider('x').chat, 'function');
});
