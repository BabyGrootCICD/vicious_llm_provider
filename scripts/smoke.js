#!/usr/bin/env node
// Post-deploy smoke test against a deployed gateway.
//   node scripts/smoke.js --base https://<host> --mode safe   # live flag off: chat must be 503, 0 tokens spent
//   node scripts/smoke.js --base https://<host> --mode live   # ONE tiny chat (max_tokens 16) + one tiny stream
//   node scripts/smoke.js --base https://<host> --mode probe  # live config, 0 tokens: health, 401, model listed (CI)
// Token: $GATEWAY_TOKEN or .ignore/gateway-client-token. Never prints the token or prompts beyond the fixed probe.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MODEL = 'deepseek-v4-flash';

export async function smoke({ base, mode, token, fetchImpl = fetch, log = console.log, healthRetries = 12, retryDelayMs = 5000 }) {
  if (!/^https:\/\//.test(base ?? '')) throw new Error('--base must be an https:// URL');
  if (!['safe', 'live', 'probe'].includes(mode)) throw new Error('--mode must be safe, live or probe');
  base = base.replace(/\/+$/, '');
  const results = [];
  const check = (name, ok, detail = '') => { results.push({ name, ok }); log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
  const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const chat = (body, headers = auth) => fetchImpl(`${base}/v1/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body) });
  const probe = { model: MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with the single word OK.' }] };

  // Edge Functions go live a little after Cloud Functions on a fresh deployment: retry briefly.
  let h = await fetchImpl(`${base}/health`);
  for (let i = 0; h.status === 404 && i < healthRetries; i++) {
    await new Promise((r) => setTimeout(r, retryDelayMs));
    h = await fetchImpl(`${base}/health`);
  }
  check('GET /health -> 200', h.status === 200, `got ${h.status}`);

  const noAuth = await chat(probe, { 'content-type': 'application/json' });
  check('chat without token -> 401', noAuth.status === 401, `got ${noAuth.status}`);

  const m = await fetchImpl(`${base}/v1/models`, { headers: auth });
  const ids = m.status === 200 ? ((await m.json()).data ?? []).map((x) => x.id) : [];
  if (mode === 'safe') check('GET /v1/models lists nothing (safe mode)', m.status === 200 && ids.length === 0, `status ${m.status}, ${ids.length} models`);
  else check(`GET /v1/models lists ${MODEL}`, ids.includes(MODEL), `status ${m.status}, [${ids.join(',')}]`);

  if (mode === 'safe') {
    const r = await chat(probe);
    const code = r.status === 503 ? (await r.json())?.error?.code : '';
    check('chat -> 503 ZERO_COST_CAPACITY_EXHAUSTED (nothing reaches the model)', r.status === 503 && code === 'ZERO_COST_CAPACITY_EXHAUSTED', `got ${r.status} ${code}`);
  } else if (mode === 'live') {
    const r = await chat(probe);
    const j = r.status === 200 ? await r.json() : await r.json().catch(() => ({}));
    const text = j?.choices?.[0]?.message?.content ?? '';
    check('chat -> 200 with content', r.status === 200 && text.length > 0, `got ${r.status} ${j?.error?.code ?? ''}; provider=${r.headers.get('x-zero-cost-provider')}; usage=${JSON.stringify(j?.usage ?? null)}`);

    const s = await chat({ ...probe, stream: true });
    const raw = s.status === 200 ? await s.text() : '';
    check('stream -> 200 SSE ending in [DONE]', s.status === 200 && raw.includes('data:') && raw.includes('[DONE]'), `got ${s.status}`);
  }

  const ok = results.every((r) => r.ok);
  log(ok ? `SMOKE ${mode.toUpperCase()} PASS` : `SMOKE ${mode.toUpperCase()} FAIL`);
  return { ok, results };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let token = process.env.GATEWAY_TOKEN;
  if (!token) { try { token = readFileSync(path.join(ROOT, '.ignore/gateway-client-token'), 'utf8').trim(); } catch { /* handled below */ } }
  if (!token) { console.error('BLOCKED: no client token ($GATEWAY_TOKEN or .ignore/gateway-client-token)'); process.exit(1); }
  smoke({ base: arg('--base') ?? process.env.GATEWAY_BASE_URL, mode: arg('--mode') ?? 'safe', token })
    .then((r) => process.exit(r.ok ? 0 : 1))
    .catch((e) => { console.error(`BLOCKED: ${e.message}`); process.exit(1); });
}
