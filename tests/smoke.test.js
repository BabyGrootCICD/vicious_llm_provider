import { test } from 'node:test';
import assert from 'node:assert/strict';
import { smoke, MODEL } from '../scripts/smoke.js';
import registry from '../config/model-registry.json' with { type: 'json' };
import policy from '../config/policy.json' with { type: 'json' };

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function fakeGateway({ live }) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(url).pathname; calls.push(p);
    const authed = init.headers?.authorization === 'Bearer t0k';
    if (p === '/health') return json(200, { status: 'ok' });
    if (!authed) return json(401, { error: { code: 'invalid_api_key' } });
    if (p === '/v1/models') return json(200, { data: live ? [{ id: MODEL }] : [] });
    if (!live) return json(503, { error: { code: 'ZERO_COST_CAPACITY_EXHAUSTED' } });
    const body = JSON.parse(init.body);
    assert.ok(body.max_tokens <= 16);
    if (body.stream) return new Response('data: {"choices":[]}\n\ndata: [DONE]\n\n', { status: 200 });
    return json(200, { choices: [{ message: { content: 'OK' } }], usage: { total_tokens: 20 } }, { 'x-zero-cost-provider': 'tencent' });
  };
  return { fetchImpl, calls };
}

test('smoke script model is the registry model routed to the allowlisted upstream', () => {
  const m = registry.models.find((x) => x.id === MODEL);
  assert.ok(m);
  assert.deepEqual(m.routes, [{ provider: 'tencent', upstream: '@makers/deepseek-v4-flash' }]);
  assert.ok(policy.providers.tencent.allowed_models.includes(m.routes[0].upstream));
});

for (const live of [false, true]) {
  const mode = live ? 'live' : 'safe';
  test(`smoke ${mode} passes against a correct gateway`, async () => {
    const { fetchImpl } = fakeGateway({ live });
    const r = await smoke({ base: 'https://gw.example', mode, token: 't0k', fetchImpl, log: () => {} });
    assert.equal(r.ok, true, JSON.stringify(r.results));
  });
  test(`smoke ${mode} fails when the live state is the opposite`, async () => {
    const { fetchImpl } = fakeGateway({ live: !live });
    const r = await smoke({ base: 'https://gw.example', mode, token: 't0k', fetchImpl, log: () => {} });
    assert.equal(r.ok, false);
  });
}

test('smoke refuses non-https base URLs', async () => {
  await assert.rejects(smoke({ base: 'http://gw.example', mode: 'safe', token: 'x', fetchImpl: fetch, log: () => {} }));
});
