// Cloudflare Pages Function proxy for the private chat page.
//
// - Cloudflare Access protects the hostname. This proxy ALSO verifies the Access JWT
//   (signature, audience, issuer, expiry, allowed email), so a misconfigured Access app still
//   leaves the API closed.
// - Only five gateway calls are forwarded; everything else is 404.
// - The gateway token lives only here (a Pages secret). The browser never sees it.
// - Bodies are streamed both ways (SSE chat replies are not buffered).

export interface ProxyEnv {
  /** e.g. https://zero-cost-serverless-llm.edgeone.dev */
  GATEWAY_URL?: string;
  /** Gateway bearer token (Pages secret). */
  GATEWAY_TOKEN?: string;
  /** Zero Trust team domain, e.g. myteam.cloudflareaccess.com */
  ACCESS_TEAM_DOMAIN?: string;
  /** Audience (AUD) tag(s) of the Access application(s), comma-separated (e.g. custom domain + pages.dev). */
  ACCESS_AUD?: string;
  /** Comma-separated emails allowed to use the page. */
  ALLOWED_EMAILS?: string;
  /** "1" skips the Access check, honoured ONLY for requests to localhost (wrangler pages dev). */
  DEV_SKIP_ACCESS?: string;
}

export interface ProxyDeps {
  fetch: typeof fetch;
  now: () => number;
}

/** `METHOD path-after-/api/` -> gateway path. */
export const ROUTES: Record<string, string> = {
  'POST chat/completions': '/v1/chat/completions',
  'GET studio': '/v1/studio/usage',
  'GET models': '/v1/models',
  'GET usage': '/v1/usage',
  'POST renewal-check': '/v1/renewal-check',
};

export function resolveRoute(method: string, pathname: string): string | null {
  const m = /^\/api\/(.+)$/.exec(pathname);
  if (!m) return null;
  return ROUTES[`${method.toUpperCase()} ${m[1].replace(/\/+$/, '')}`] ?? null;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const fail = (status: number, code: string, message: string) => json(status, { error: { code, message, type: 'proxy_error' } });

// ---- Cloudflare Access JWT ----------------------------------------------------------------

function b64urlBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const b64urlJson = (s: string) => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));

interface Jwk { kid?: string; kty: string; n?: string; e?: string; alg?: string }
let jwksCache: { url: string; at: number; keys: Jwk[] } | null = null;
const JWKS_TTL_MS = 10 * 60 * 1000;

async function jwks(url: string, deps: ProxyDeps, refresh = false): Promise<Jwk[]> {
  if (!refresh && jwksCache && jwksCache.url === url && deps.now() - jwksCache.at < JWKS_TTL_MS) return jwksCache.keys;
  const r = await deps.fetch(url);
  if (!r.ok) throw new Error(`jwks ${r.status}`);
  const keys = ((await r.json()) as { keys?: Jwk[] }).keys ?? [];
  jwksCache = { url, at: deps.now(), keys };
  return keys;
}
/** Test hook. */
export function clearJwksCache() { jwksCache = null; }

export type AccessResult = { ok: true; email: string } | { ok: false; reason: string };

export async function verifyAccessJwt(token: string | null, env: ProxyEnv, deps: ProxyDeps): Promise<AccessResult> {
  if (!token) return { ok: false, reason: 'missing_access_jwt' };
  const team = (env.ACCESS_TEAM_DOMAIN ?? '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!team || !env.ACCESS_AUD || !env.ALLOWED_EMAILS) return { ok: false, reason: 'access_not_configured' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed_jwt' };
  let header: { alg?: string; kid?: string };
  let claims: { aud?: string | string[]; iss?: string; exp?: number; nbf?: number; email?: string };
  try {
    header = b64urlJson(parts[0]);
    claims = b64urlJson(parts[1]);
  } catch {
    return { ok: false, reason: 'malformed_jwt' };
  }
  if (header.alg !== 'RS256') return { ok: false, reason: 'unsupported_alg' };

  const url = `https://${team}/cdn-cgi/access/certs`;
  let keys: Jwk[];
  try {
    keys = await jwks(url, deps);
    if (!keys.some((k) => k.kid === header.kid)) keys = await jwks(url, deps, true); // key rotation
  } catch {
    return { ok: false, reason: 'jwks_unavailable' };
  }
  const jwk = keys.find((k) => k.kid === header.kid && k.kty === 'RSA');
  if (!jwk) return { ok: false, reason: 'unknown_key' };
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]) as BufferSource, signed))) return { ok: false, reason: 'bad_signature' };
  } catch {
    return { ok: false, reason: 'bad_signature' };
  }

  const nowS = Math.floor(deps.now() / 1000);
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const accepted = env.ACCESS_AUD.split(',').map((a) => a.trim()).filter(Boolean);
  if (!auds.some((a) => typeof a === 'string' && accepted.includes(a))) return { ok: false, reason: 'wrong_audience' };
  if (claims.iss !== `https://${team}`) return { ok: false, reason: 'wrong_issuer' };
  if (typeof claims.exp !== 'number' || claims.exp <= nowS) return { ok: false, reason: 'expired' };
  if (typeof claims.nbf === 'number' && claims.nbf > nowS + 60) return { ok: false, reason: 'not_yet_valid' };
  const allowed = env.ALLOWED_EMAILS.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  const email = (claims.email ?? '').toLowerCase();
  if (!email || !allowed.includes(email)) return { ok: false, reason: 'email_not_allowed' };
  return { ok: true, email };
}

function isLocal(url: URL) {
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
}

// ---- proxy --------------------------------------------------------------------------------

const PASS_RESPONSE_HEADERS = ['content-type', 'x-request-id', 'x-zero-cost-provider', 'retry-after'];

export async function handleProxy(request: Request, env: ProxyEnv, deps: ProxyDeps = { fetch: (i, o) => fetch(i, o), now: Date.now }): Promise<Response> {
  const url = new URL(request.url);
  const upstreamPath = resolveRoute(request.method, url.pathname);
  if (!upstreamPath) return fail(404, 'not_found', 'Not found.');

  const devSkip = env.DEV_SKIP_ACCESS === '1' && isLocal(url);
  if (!devSkip) {
    const access = await verifyAccessJwt(request.headers.get('cf-access-jwt-assertion'), env, deps);
    if (!access.ok) return fail(403, 'access_denied', `Cloudflare Access check failed (${access.reason}).`);
  }

  const gateway = (env.GATEWAY_URL ?? '').replace(/\/+$/, '');
  if (!/^https:\/\//.test(gateway) && !(devSkip && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(gateway))) {
    return fail(500, 'proxy_not_configured', 'GATEWAY_URL must be an https URL.');
  }
  if (!env.GATEWAY_TOKEN) return fail(500, 'proxy_not_configured', 'GATEWAY_TOKEN secret is not set.');

  const headers: Record<string, string> = { authorization: `Bearer ${env.GATEWAY_TOKEN}` };
  const ct = request.headers.get('content-type');
  if (ct) headers['content-type'] = ct;
  // `duplex` is required by undici (Node) for streamed request bodies; Workers ignore it.
  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers,
    body: request.method === 'POST' ? request.body : undefined,
    signal: request.signal,
    duplex: 'half',
  };
  let upstream: Response;
  try {
    upstream = await deps.fetch(gateway + upstreamPath, init);
  } catch {
    return fail(502, 'gateway_unreachable', 'The gateway could not be reached.');
  }
  const out = new Headers({ 'cache-control': 'no-store' });
  for (const h of PASS_RESPONSE_HEADERS) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
}
