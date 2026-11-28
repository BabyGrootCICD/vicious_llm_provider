import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyAlibaba, createAlibabaProvider, isAllowedAlibabaBaseUrl, FREE_TIER_ONLY_CODE } from '../providers/alibaba/model-studio.js';
import { classifyTencent, createTencentProvider, DEFAULT_BASE_URL } from '../providers/tencent/models.js';
import { sseStream } from '../providers/mock.js';

const fakeFetch = (status, body, calls = []) => async (url, init) => {
  calls.push({ url, init });
  if (body instanceof ReadableStream) return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
};

test('Alibaba FreeTierOnly 403 -> quota_exhausted + disable model', () => {
  assert.deepEqual(classifyAlibaba(403, FREE_TIER_ONLY_CODE), { kind: 'quota_exhausted', code: FREE_TIER_ONLY_CODE, disable: 'model' });
});

test('Alibaba arrears / billing / unexplained 403 -> billing + disable provider', () => {
  for (const [s, c] of [[400, 'Arrearage'], [402, null], [403, 'AccessDenied'], [403, null], [400, 'Overdue.Payment']]) {
    const r = classifyAlibaba(s, c);
    assert.equal(r.kind, 'billing', `${s} ${c}`);
    assert.equal(r.disable, 'provider');
  }
});

test('Alibaba throttling / 5xx -> unavailable; 400 -> client_error', () => {
  assert.equal(classifyAlibaba(429, 'Throttling').kind, 'unavailable');
  assert.equal(classifyAlibaba(500, null).kind, 'unavailable');
  assert.equal(classifyAlibaba(400, 'InvalidParameter').kind, 'client_error');
  assert.equal(classifyAlibaba(401, 'InvalidApiKey').kind, 'auth');
});

test('Alibaba base URL must be a Singapore endpoint', () => {
  assert.ok(isAllowedAlibabaBaseUrl('https://ws-abc123.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'));
  assert.ok(isAllowedAlibabaBaseUrl('https://dashscope-intl.aliyuncs.com/compatible-mode/v1'));
  assert.ok(!isAllowedAlibabaBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1'));
  assert.ok(!isAllowedAlibabaBaseUrl('https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'));
  assert.ok(!isAllowedAlibabaBaseUrl('http://dashscope-intl.aliyuncs.com/compatible-mode/v1'));
  assert.ok(!isAllowedAlibabaBaseUrl('https://evil.example/ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'));
});

test('Alibaba provider with non-Singapore URL is unconfigured and never fetches', async () => {
  const calls = [];
  const p = createAlibabaProvider({ ALIBABA_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', ALIBABA_API_KEY: 'k' }, fakeFetch(200, {}, calls));
  assert.equal(p.configured, false);
  const r = await p.chat({ upstream: 'm', body: { messages: [] } });
  assert.equal(r.ok, false);
  assert.equal(calls.length, 0);
});

test('Alibaba provider parses OpenAI-style and DashScope-style error bodies', async () => {
  const env = { ALIBABA_BASE_URL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', ALIBABA_API_KEY: 'k' };
  const a = await createAlibabaProvider(env, fakeFetch(403, { error: { code: FREE_TIER_ONLY_CODE, message: 'x' } })).chat({ upstream: 'm', body: {} });
  assert.equal(a.kind, 'quota_exhausted');
  const b = await createAlibabaProvider(env, fakeFetch(403, { code: FREE_TIER_ONLY_CODE, message: 'x' })).chat({ upstream: 'm', body: {} });
  assert.equal(b.disable, 'model');
});

test('Tencent classification is conservative', () => {
  assert.equal(classifyTencent(402).kind, 'billing');
  assert.equal(classifyTencent(403).kind, 'billing');
  assert.equal(classifyTencent(429).kind, 'quota_exhausted');
  assert.equal(classifyTencent(502).kind, 'unavailable');
  assert.equal(classifyTencent(401).kind, 'auth');
});

test('Tencent provider sends upstream model id and bearer key to the Makers AI gateway', async () => {
  const calls = [];
  const p = createTencentProvider({ AI_GATEWAY_API_KEY: 'secret' }, fakeFetch(200, { choices: [] }, calls));
  const r = await p.chat({ upstream: '@makers/x', body: { model: 'default', messages: [] } });
  assert.equal(r.ok, true);
  assert.equal(calls[0].url, `${DEFAULT_BASE_URL}/chat/completions`);
  assert.equal(JSON.parse(calls[0].init.body).model, '@makers/x');
  assert.equal(calls[0].init.headers.authorization, 'Bearer secret');
});

test('Tencent provider passes streams through untouched', async () => {
  const p = createTencentProvider({ AI_GATEWAY_API_KEY: 'k' }, fakeFetch(200, sseStream('m')));
  const r = await p.chat({ upstream: 'm', body: { stream: true } });
  assert.ok(r.stream instanceof ReadableStream);
});

test('network failure -> unavailable', async () => {
  const p = createTencentProvider({ AI_GATEWAY_API_KEY: 'k' }, async () => { throw new TypeError('fetch failed'); });
  const r = await p.chat({ upstream: 'm', body: {} });
  assert.equal(r.kind, 'unavailable');
});

test('Tencent base URL must be https', () => {
  assert.throws(() => createTencentProvider({ AI_GATEWAY_BASE_URL: 'http://x' }));
});
