// Minimal Tencent Cloud API v3 client (TC3-HMAC-SHA256). No dependencies.
// Used only for READ-ONLY calls by scripts/cost-guard.js. Never logs credentials.
import { createHash, createHmac } from 'node:crypto';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();

export function signRequest({ secretId, secretKey, service, host, action, version, payload, timestamp, region }) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const canonical = ['POST', '/', '', `content-type:application/json; charset=utf-8\nhost:${host}\n`, 'content-type;host', sha256(payload)].join('\n');
  const scope = `${date}/${service}/tc3_request`;
  const toSign = ['TC3-HMAC-SHA256', timestamp, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(`TC3${secretKey}`, date), service), 'tc3_request');
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  const headers = {
    authorization: `TC3-HMAC-SHA256 Credential=${secretId}/${scope}, SignedHeaders=content-type;host, Signature=${signature}`,
    'content-type': 'application/json; charset=utf-8',
    host,
    'x-tc-action': action,
    'x-tc-timestamp': String(timestamp),
    'x-tc-version': version,
  };
  if (region) headers['x-tc-region'] = region;
  return headers;
}

/** @returns {Promise<object>} the `Response` object. Throws on transport errors or API `Error`. */
export async function callTencent({ secretId, secretKey, service, version, action, params = {}, region, fetchImpl = globalThis.fetch, now = Date.now() }) {
  if (!secretId || !secretKey) throw new Error('missing credentials');
  const host = `${service}.tencentcloudapi.com`;
  const payload = JSON.stringify(params);
  const headers = signRequest({ secretId, secretKey, service, host, action, version, payload, timestamp: Math.floor(now / 1000), region });
  const res = await fetchImpl(`https://${host}`, { method: 'POST', headers, body: payload, signal: AbortSignal.timeout(20000) });
  const body = await res.json();
  const r = body?.Response;
  if (!r) throw new Error(`${service}:${action} returned no Response (HTTP ${res.status})`);
  if (r.Error) throw new Error(`${service}:${action} ${r.Error.Code}`);
  return r;
}
