import { test } from 'node:test';
import assert from 'node:assert/strict';
import registryJson from '../config/model-registry.json' with { type: 'json' };
import { buildDeps } from '../src/runtime.ts';
import { routeChat } from '../src/router.ts';
import { MemoryStore } from '../src/budget.ts';
import { sha256Hex } from '../src/auth.ts';
import { validateChatRequest } from '../src/core.ts';
import { createMockProvider } from '../providers/mock.ts';
import { createModalProvider } from '../providers/modal.ts';
import { basePolicy, validEvidence, NOW, TOKEN } from './helpers.ts';

const MODEL = 'gemma-4-31b-heretic';
const BASE = 'https://ws--zc-uncensored-api.modal.run/v1';
const iso = (ms: number) => new Date(ms).toISOString();

function modalEvidence(now = NOW) {
  return {
    ...validEvidence(now),
    modal: {
      plan: 'starter', spend_limit_usd: 0, workspace_budget_usd: 30, payment_method_bound: true,
      payment_card: { type: 'virtual', spend_limit_usd: 5, auto_top_up: false, verified_at: iso(now - 86400e3) },
      verified_at: iso(now - 86400e3), operator: 'tester',
    },
  };
}

async function deps({ modal = null as any, env = { TENCENT_LIVE: '1', MODAL_LIVE: '1' } as Record<string, string>, evidence = modalEvidence() } = {}) {
  return buildDeps(env, {
    policy: basePolicy(), registry: registryJson, evidence, store: new MemoryStore(),
    providers: { tencent: createMockProvider('tencent', null), modal: createMockProvider('modal', modal) },
    tokenHashes: [await sha256Hex(TOKEN)], clock: () => NOW,
  });
}

async function route(d: any, body: any = { model: MODEL, messages: [{ role: 'user', content: 'hi' }] }) {
  const v = validateChatRequest(body, d.policy.limits);
  assert.ok(v.ok);
  return routeChat({ body: v.value, needs: v.needs, deps: d, now: d.clock() });
}

test('modal: shipped registry serves the uncensored model from Modal first', async () => {
  const d = await deps();
  const r = await route(d);
  assert.equal(r.ok, true);
  assert.equal((r as any).provider, 'modal');
  assert.equal((r as any).upstream, MODEL);
  assert.equal(d.providers.tencent.calls.length, 0);
});

test('modal: credit cap reached -> deepseek, no retry, no kill switch', async () => {
  const d = await deps({ modal: { ok: false, kind: 'quota_exhausted', status: 503, code: 'modal_budget_exhausted' } });
  const r = await route(d);
  assert.equal(r.ok, true);
  assert.equal((r as any).provider, 'tencent');
  assert.equal(d.providers.modal.calls.length, 1);
  assert.equal(await d.store!.get('disabled/modal'), null);
});

test('modal: cold-start timeout / outage -> deepseek', async () => {
  const d = await deps({ modal: { ok: false, kind: 'unavailable', status: 0, code: 'network_error' } });
  const r = await route(d);
  assert.equal(r.ok, true);
  assert.equal((r as any).provider, 'tencent');
});

test('modal: MODAL_LIVE off or evidence missing -> skipped without a call', async () => {
  for (const [env, evidence, reason] of [
    [{ TENCENT_LIVE: '1' }, modalEvidence(), 'live_flag_off'],
    [{ TENCENT_LIVE: '1', MODAL_LIVE: '1' }, validEvidence(), 'no_modal_evidence'],
  ] as const) {
    const d = await deps({ env: env as any, evidence: evidence as any });
    const r = await route(d);
    assert.equal(r.ok, true);
    assert.equal((r as any).provider, 'tencent');
    assert.equal(d.providers.modal.calls.length, 0);
    assert.deepEqual(r.attempts[0], { provider: 'modal', outcome: reason });
  }
});

test('modal: tool calls skip Modal (route capability)', async () => {
  const d = await deps();
  const r = await route(d, {
    model: MODEL, messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: {} } } }],
  });
  assert.equal((r as any).provider, 'tencent');
  assert.equal(d.providers.modal.calls.length, 0);
});

test('modal provider: base URL must be https modal.run, cap 503 classified as quota', async () => {
  assert.equal(createModalProvider({}).configured, false);
  assert.throws(() => createModalProvider({ MODAL_BASE_URL: 'http://x.modal.run/v1', MODAL_API_KEY: 'k' }));
  assert.throws(() => createModalProvider({ MODAL_BASE_URL: 'https://evil.example/v1', MODAL_API_KEY: 'k' }));
  let seen: any = null;
  const p = createModalProvider({ MODAL_BASE_URL: BASE, MODAL_API_KEY: 'k' }, async (url, init) => {
    seen = { url: String(url), auth: (init!.headers as any).authorization, body: JSON.parse(String(init!.body)) };
    return Response.json({ error: { code: 'modal_budget_exhausted', type: 'capacity', message: 'cap' } }, { status: 503 });
  });
  const r = await p.chat({ upstream: MODEL, body: { messages: [] } });
  assert.equal(seen.url, `${BASE}/chat/completions`);
  assert.equal(seen.auth, 'Bearer k');
  assert.equal(seen.body.model, MODEL);
  assert.equal(r.ok, false);
  assert.equal((r as any).kind, 'quota_exhausted');
  const down = createModalProvider({ MODAL_BASE_URL: BASE, MODAL_API_KEY: 'k' }, async () => new Response('x', { status: 502 }));
  assert.equal(((await down.chat({ upstream: MODEL, body: { messages: [] } })) as any).kind, 'unavailable');
});
