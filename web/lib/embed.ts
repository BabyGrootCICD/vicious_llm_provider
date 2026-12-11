// Public, Access-bypassed dashboard endpoints for emails and web pages:
//   GET /img/usage.png?k=<EMBED_KEY>[&theme=dark&w=600]
//   GET /img/usage.gif?k=...
//   GET /embed?k=...                     (iframe view, web pages only)
//
// - Cloudflare Access is bypassed for /img and /embed (email clients cannot log in), so the
//   secret `k` (Pages secret EMBED_KEY) is the guard: a wrong/missing key gets a plain 404.
// - Usage is fetched from the gateway at most once per CACHE_MS per isolate (each fetch is one
//   Cloud Function execution), and the last good value is reused if the gateway fails.
// - Rendered bytes are cached per variant for the same window (GIF encoding is the CPU cost).
import { renderGif, renderHtml, renderPng, type Theme, type Usage } from './dashboard.ts';

export interface EmbedEnv {
  GATEWAY_URL?: string;
  GATEWAY_TOKEN?: string;
  EMBED_KEY?: string;
}
export interface EmbedDeps { fetch: typeof fetch; now: () => number }
export type EmbedKind = 'png' | 'gif' | 'html';

export const CACHE_MS = 60_000;
export const MIN_KEY_LENGTH = 24;

let usageCache: { at: number; usage: Usage } | null = null;
const renderCache = new Map<string, { at: number; body: Uint8Array | string }>();
/** Test hook. */
export function clearEmbedCache() { usageCache = null; renderCache.clear(); }

export function kindFor(pathname: string): EmbedKind | null {
  if (/^\/img\/usage\.png$/.test(pathname)) return 'png';
  if (/^\/img\/usage\.gif$/.test(pathname)) return 'gif';
  if (/^\/embed\/?$/.test(pathname)) return 'html';
  return null;
}

export function keyMatches(given: string | null, expected: string | undefined): boolean {
  if (!expected || expected.length < MIN_KEY_LENGTH || !given || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

async function fetchUsage(env: EmbedEnv, deps: EmbedDeps): Promise<{ usage: Usage | null; at: number }> {
  const now = deps.now();
  if (usageCache && now - usageCache.at < CACHE_MS) return usageCache;
  const gateway = (env.GATEWAY_URL ?? '').replace(/\/+$/, '');
  try {
    if (!/^https?:\/\//.test(gateway) || !env.GATEWAY_TOKEN) throw new Error('not configured');
    const r = await deps.fetch(`${gateway}/v1/usage`, { headers: { authorization: `Bearer ${env.GATEWAY_TOKEN}` } });
    const body = (await r.json()) as Usage;
    if (!r.ok || !body?.resources) throw new Error(`usage ${r.status}`);
    usageCache = { at: now, usage: body };
    return usageCache;
  } catch {
    // Last good value (marked by its own timestamp), else the "unavailable" image.
    return usageCache ?? { usage: null, at: now };
  }
}

const notFound = () => new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store', 'content-type': 'text/plain' } });

export async function handleEmbed(request: Request, env: EmbedEnv, deps: EmbedDeps = { fetch: (i, o) => fetch(i, o), now: Date.now }): Promise<Response> {
  const url = new URL(request.url);
  const kind = kindFor(url.pathname);
  if (!kind || (request.method !== 'GET' && request.method !== 'HEAD')) return notFound();
  if (!keyMatches(url.searchParams.get('k'), env.EMBED_KEY)) return notFound();

  const theme: Theme = url.searchParams.get('theme') === 'dark' ? 'dark' : 'light';
  const w = Number(url.searchParams.get('w'));
  const width = Number.isFinite(w) && w >= 400 && w <= 900 ? Math.round(w) : 600;
  const variant = `${kind}:${theme}:${width}`;

  const now = deps.now();
  let hit = renderCache.get(variant);
  if (!hit || now - hit.at >= CACHE_MS) {
    const { usage, at } = await fetchUsage(env, deps);
    const o = { theme, width, now: at };
    const body = kind === 'png' ? await renderPng(usage, o) : kind === 'gif' ? renderGif(usage, o) : renderHtml(usage, o);
    hit = { at: now, body };
    renderCache.set(variant, hit);
  }

  const headers = new Headers({
    'cache-control': `public, max-age=${CACHE_MS / 1000}`,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'last-modified': new Date(hit.at).toUTCString(),
  });
  if (kind === 'html') {
    headers.set('content-type', 'text/html; charset=utf-8');
    headers.set('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors *; base-uri 'none'; form-action 'none'");
  } else {
    headers.set('content-type', kind === 'png' ? 'image/png' : 'image/gif');
    headers.set('content-security-policy', "default-src 'none'");
  }
  return new Response(request.method === 'HEAD' ? null : (hit.body as BodyInit), { status: 200, headers });
}
