import { test } from 'node:test';
import assert from 'node:assert/strict';
import registryJson from '../config/model-registry.json' with { type: 'json' };
import { buildDeps } from '../src/runtime.ts';
import { routeChat } from '../src/router.ts';
import { handleStudioUsage } from '../src/gateway.ts';
import { MemoryStore } from '../src/budget.ts';
import { sha256Hex } from '../src/auth.ts';
import { validateChatRequest } from '../src/core.ts';
import { studioMonth, minutesKey, HEARTBEAT_KEY } from '../src/studio.ts';
import { createMockProvider } from '../providers/mock.ts';
import { createStudioProvider } from '../providers/tencent/studio.ts';
import { basePolicy, validEvidence, NOW, TOKEN } from './helpers.ts';

const MODEL = 'llama3.2-abliterate';
const STUDIO_UP = 'huihui_ai/llama3.2-abliterate:3b';
const DOWN = { ok: false, kind: 'unavailable', status: 530, code: null } as const;

async function deps({ studio = null as any, env = { TENCENT_LIVE: '1', STUDIO_LIVE: '1' }, store = new MemoryStore(), now = NOW } = {}) {
  return buildDeps(env, {
    policy: basePolicy(), registry: registryJson, evidence: validEvidence(now), store,
    providers: { tencent: createMockProvider('tencent', null), studio: createMockProvider('studio', studio) },
    tokenHashes: [await sha256Hex(TOKEN)], clock: () => now,
  });
}

async function route(d, body: any = { model: MODEL, messages: [{ role: 'user', content: 'hi' }] }) {
  const v = validateChatRequest(body, d.policy.limits);
  assert.ok(v.ok);
  return routeChat({ body: v.value, needs: v.needs, deps: d, now: d.clock() });
}

test('shipped registry: abliterated model is served by the Studio GPU first', async () => {
  const d = await deps();
  const r = await route(d);
  assert.equal(r.ok, true);
  assert.equal(r.provider, 'studio');
  assert.equal(r.upstream, STUDIO_UP);
  assert.equal(d.providers.tencent.calls.length, 0);
});

test('stopped workspace -> falls back to Makers deepseek, no kill switch', async () => {
  const d = await deps({ studio: DOWN });
  const r = await route(d);
  assert.equal(r.ok, true);
  assert.equal(r.provider, 'tencent');
  assert.equal(r.upstream, '@makers/deepseek-v4-flash');
  assert.equal(await d.store!.get('disabled/studio'), null);
});

test('STUDIO_LIVE off -> Studio skipped without a call', async () => {
  const d = await deps({ env: { TENCENT_LIVE: '1', STUDIO_LIVE: '0' } });
  const r = await route(d);
  assert.equal(r.ok, true);
  assert.equal(r.provider, 'tencent');
  assert.equal(d.providers.studio.calls.length, 0);
  assert.deepEqual(r.attempts[0], { provider: 'studio', outcome: 'live_flag_off' });
});

test('tool calls skip Studio (route capability) and go to deepseek', async () => {
  const d = await deps();
  const r = await route(d, {
    model: MODEL, messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: {} } } }],
  });
  assert.equal(r.ok, true);
  assert.equal(r.provider, 'tencent');
  assert.equal(d.providers.studio.calls.length, 0);
});

test('studio provider: unconfigured falls back, http base url refused', async () => {
  assert.equal(createStudioProvider({}).configured, false);
  assert.throws(() => createStudioProvider({ STUDIO_BASE_URL: 'http://x/v1', STUDIO_API_KEY: 'k' }));
  const p = createStudioProvider({ STUDIO_BASE_URL: 'https://s.example/v1', STUDIO_API_KEY: 'k' }, async () => new Response('bad gateway', { status: 502 }));
  const r = await p.chat({ upstream: STUDIO_UP, body: { messages: [] } });
  assert.equal(r.ok, false);
  assert.equal((r as any).kind, 'unavailable');
});

const req = (method: string, body?: unknown, token: string | null = TOKEN) => new Request('http://local/v1/studio/usage', {
  method,
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});

test('studio usage: auth required', async () => {
  const d = await deps();
  assert.equal((await handleStudioUsage(req('GET', undefined, null), d)).status, 401);
});

test('studio usage: heartbeat is monotonic, cap is 80% of 10,000, running window', async () => {
  const store = new MemoryStore();
  let d = await deps({ store });
  let r = await (await handleStudioUsage(req('GET'), d)).json();
  assert.equal(r.minutes_used, 0);
  assert.equal(r.minutes_cap, 8000);
  assert.equal(r.running, false);
  assert.equal(r.idle_stop_minutes, 10);

  r = await (await handleStudioUsage(req('POST', { minutes: 120 }), d)).json();
  assert.equal(r.minutes_used, 120);
  assert.equal(r.running, true);
  // A rebuilt workspace restarts its own counter at 0: the ledger keeps the higher value.
  r = await (await handleStudioUsage(req('POST', { minutes: 3 }), d)).json();
  assert.equal(r.minutes_used, 120);

  await store.put(minutesKey(NOW), 8000);
  r = await (await handleStudioUsage(req('GET'), d)).json();
  assert.equal(r.exhausted, true);

  d = await deps({ store, now: NOW + 4 * 60_000 });
  r = await (await handleStudioUsage(req('GET'), d)).json();
  assert.equal(r.running, false, 'no heartbeat for 4 minutes = stopped');
});

test('studio usage: bad minutes rejected, unreadable ledger fails closed', async () => {
  const store = new MemoryStore();
  const d = await deps({ store });
  assert.equal((await handleStudioUsage(req('POST', { minutes: -1 }), d)).status, 400);
  assert.equal((await handleStudioUsage(req('POST', { minutes: 'x' }), d)).status, 400);
  await store.put(minutesKey(NOW), 'garbage');
  assert.equal((await handleStudioUsage(req('GET'), d)).status, 500);
  assert.equal(await store.get(HEARTBEAT_KEY), null);
});

test('studio month is Beijing-time calendar month', () => {
  assert.equal(studioMonth(Date.parse('2026-11-30T15:59:59Z')), '2026-11');
  assert.equal(studioMonth(Date.parse('2026-11-30T16:00:00Z')), '2026-12');
});
