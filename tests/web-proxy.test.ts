// Cloudflare Pages proxy for the chat page (web/lib/proxy.ts): route allowlist, Access JWT
// verification with a real RSA signature, token injection, streaming pass-through.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleProxy, resolveRoute, verifyAccessJwt, clearJwksCache } from '../web/lib/proxy.ts';

const TEAM = 'myteam.cloudflareaccess.com';
const AUD = 'aud-tag-123';
const NOW = Date.parse('2026-12-04T12:00:00Z');
const ENV = { GATEWAY_URL: 'https://gw.example', GATEWAY_TOKEN: 'gw-secret-token', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ALLOWED_EMAILS: 'Me@Example.com' };

const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
const { privateKey, publicKey } = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
);
const pubJwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1' };

async function jwt(claims = {}, header = {}) {
  const h = b64url(JSON.stringify({ alg: 'RS256', kid: 'k1', ...header }));
  const p = b64url(JSON.stringify({ aud: [AUD], iss: `https://${TEAM}`, exp: NOW / 1000 + 600, email: 'me@example.com', ...claims }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64url(new Uint8Array(sig))}`;
}

function deps(gateway = async () => new Response('{}', { headers: { 'content-type': 'application/json' } })) {
  const calls = [];
  return {
    calls,
    now: () => NOW,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url) === `https://${TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [pubJwk] });
      return gateway(String(url), init);
    },
  };
}

test('only the five chat-page routes are forwarded', () => {
  assert.equal(resolveRoute('GET', '/api/studio'), '/v1/studio/usage');
  assert.equal(resolveRoute('POST', '/api/studio'), null, 'heartbeats come from the workspace, never the browser');
  assert.equal(resolveRoute('POST', '/api/chat/completions'), '/v1/chat/completions');
  assert.equal(resolveRoute('GET', '/api/usage'), '/v1/usage');
  assert.equal(resolveRoute('POST', '/api/renewal-check'), '/v1/renewal-check');
  assert.equal(resolveRoute('GET', '/api/models'), '/v1/models');
  assert.equal(resolveRoute('GET', '/api/chat/completions'), null);
  assert.equal(resolveRoute('POST', '/api/usage'), null);
  assert.equal(resolveRoute('GET', '/api/internal/daily-check'), null);
  assert.equal(resolveRoute('GET', '/api/../v1/usage'), null);
  assert.equal(resolveRoute('GET', '/v1/usage'), null);
});

test('Access JWT: valid token for an allowed email passes; every bad variant fails', async () => {
  clearJwksCache();
  const d = deps();
  assert.deepEqual(await verifyAccessJwt(await jwt(), ENV, d), { ok: true, email: 'me@example.com' });
  const reason = async (token, env = ENV) => ((await verifyAccessJwt(token, env, d)) as { reason?: string }).reason;
  assert.equal(await reason(null), 'missing_access_jwt');
  assert.equal(await reason('a.b'), 'malformed_jwt');
  assert.equal(await reason(await jwt({}, { alg: 'HS256' })), 'unsupported_alg');
  assert.equal(await reason(await jwt({}, { kid: 'other' })), 'unknown_key');
  assert.equal(await reason(await jwt({ aud: ['someone-else'] })), 'wrong_audience');
  assert.equal(await reason(await jwt({ iss: 'https://evil.cloudflareaccess.com' })), 'wrong_issuer');
  assert.equal(await reason(await jwt({ exp: NOW / 1000 - 1 })), 'expired');
  assert.equal(await reason(await jwt({ email: 'intruder@example.com' })), 'email_not_allowed');
  const good = await jwt();
  const tampered = good.split('.');
  tampered[1] = b64url(JSON.stringify({ aud: [AUD], iss: `https://${TEAM}`, exp: NOW / 1000 + 600, email: 'me@example.com', admin: true }));
  assert.equal(await reason(tampered.join('.')), 'bad_signature');
  assert.equal(await reason(good, { ...ENV, ACCESS_AUD: '' }), 'access_not_configured');
  // Several Access apps (custom domain + pages.dev) each have their own AUD tag.
  assert.equal((await verifyAccessJwt(good, { ...ENV, ACCESS_AUD: `other-aud, ${AUD}` }, d)).ok, true);
});

test('proxy: 403 without Access, 404 for unknown routes, token never reaches the browser', async () => {
  clearJwksCache();
  const d = deps();
  const denied = await handleProxy(new Request('https://chat.example/api/usage'), ENV, d);
  assert.equal(denied.status, 403);
  assert.equal(d.calls.filter((c) => c.url.startsWith('https://gw.example')).length, 0);
  assert.equal((await handleProxy(new Request('https://chat.example/api/secret'), ENV, d)).status, 404);
  const ok = await handleProxy(new Request('https://chat.example/api/usage', { headers: { 'cf-access-jwt-assertion': await jwt() } }), ENV, d);
  assert.equal(ok.status, 200);
  const gw = d.calls.find((c) => c.url === 'https://gw.example/v1/usage');
  assert.equal(gw.init.headers.authorization, 'Bearer gw-secret-token');
  for (const [, v] of ok.headers) assert.doesNotMatch(v, /gw-secret-token/);
});

test('proxy: streams the chat body through and keeps gateway status and headers', async () => {
  clearJwksCache();
  const sse = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
  const d = deps(async (url, init) => {
    assert.equal(url, 'https://gw.example/v1/chat/completions');
    assert.equal(init.method, 'POST');
    assert.equal(JSON.parse(await new Response(init.body).text()).model, 'deepseek-v4-flash');
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream', 'x-zero-cost-provider': 'tencent', 'set-cookie': 'x=1' } });
  });
  const res = await handleProxy(new Request('https://chat.example/api/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': await jwt() }, body: JSON.stringify({ model: 'deepseek-v4-flash' }),
  }), ENV, d);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  assert.equal(res.headers.get('x-zero-cost-provider'), 'tencent');
  assert.equal(res.headers.get('set-cookie'), null);
  assert.equal(await res.text(), sse);
});

test('proxy: DEV_SKIP_ACCESS works only on localhost; non-https gateway refused in production', async () => {
  const d = deps();
  const dev = { ...ENV, DEV_SKIP_ACCESS: '1', GATEWAY_URL: 'http://127.0.0.1:8787' };
  assert.equal((await handleProxy(new Request('http://localhost:8788/api/usage'), dev, d)).status, 200);
  assert.equal((await handleProxy(new Request('https://chat.example/api/usage'), dev, d)).status, 403);
  const res = await handleProxy(new Request('https://chat.example/api/usage', { headers: { 'cf-access-jwt-assertion': await jwt() } }), { ...ENV, GATEWAY_URL: 'http://gw.example' }, d);
  assert.equal(res.status, 500);
});
