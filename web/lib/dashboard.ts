// Draws the free-tier dashboard (same data as the chat page's meters, from gateway /v1/usage)
// as a PNG, an animated GIF, or a script-free HTML view for iframes.
import { Canvas, charWidth, encodeGif, encodePng, textWidth, type Rgb } from './raster.ts';

export interface UsageResource {
  used: number | null;
  cap: number;
  official_limit?: number;
  unit?: string;
  period?: string;
  exhausted?: boolean;
}
export interface Usage {
  cycle?: { start?: string; next_reset?: string };
  paused?: { resource?: string; reason?: string } | null;
  resources?: Record<string, UsageResource>;
}
export type Theme = 'light' | 'dark';
export interface DrawOptions { theme: Theme; width: number; now: number }

export const LABELS: Record<string, string> = {
  model_tokens: 'Model tokens',
  cloud_executions: 'Cloud Function calls',
  edge_executions: 'Edge Function calls',
  kv_bytes: 'KV storage',
  blob_bytes: 'Blob storage',
};

// Palette index: 0 bg, 1 panel, 2 text, 3 muted, 4 track, 5 ok, 6 warn, 7 bad.
const PALETTES: Record<Theme, Rgb[]> = {
  light: [[0xf7, 0xf7, 0xf5], [0xff, 0xff, 0xff], [0x1d, 0x1d, 0x1b], [0x6b, 0x6b, 0x66], [0xe4, 0xe4, 0xdf], [0x2e, 0x8b, 0x57], [0xc9, 0x8a, 0x00], [0xc0, 0x39, 0x2b]],
  dark: [[0x16, 0x16, 0x15], [0x1f, 0x1f, 0x1d], [0xec, 0xec, 0xe8], [0xa0, 0xa0, 0x9a], [0x33, 0x33, 0x2f], [0x5c, 0xc2, 0x8b], [0xe2, 0xb2, 0x3f], [0xef, 0x74, 0x66]],
};
const HEX = (rgb: Rgb) => `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}`;

const S = 2; // font scale
const PAD = 20;
const ROW = 44;
const TOP = 76;
export const dashboardHeight = (resources: number) => TOP + ROW * Math.max(1, resources) + 30;

export function fmt(n: number | null | undefined, unit?: string): string {
  if (n === null || n === undefined) return '?';
  if (unit !== 'bytes') {
    if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
    if (n >= 1e4) return `${Math.round(n / 1e3)}k`;
    return Math.round(n).toLocaleString('en-US');
  }
  if (n >= 2 ** 30) return `${(n / 2 ** 30).toFixed(2)} GB`;
  if (n >= 2 ** 20) return `${(n / 2 ** 20).toFixed(1)} MB`;
  if (n >= 2 ** 10) return `${(n / 2 ** 10).toFixed(1)} KB`;
  return `${n} B`;
}
const ymd = (iso?: string) => (iso ? new Date(iso).toISOString().slice(0, 10) : '?');
const stamp = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

interface Row { label: string; value: string; pct: number; colour: number }
function rows(u: Usage): Row[] {
  return Object.entries(u.resources ?? {}).map(([key, r]) => {
    const pct = r.used === null ? 100 : Math.min(100, (r.used / r.cap) * 100);
    return {
      label: LABELS[key] ?? key,
      value: `${fmt(r.used, r.unit)} / ${fmt(r.cap, r.unit)}`,
      pct,
      colour: r.exhausted || pct >= 100 ? 7 : pct >= 60 ? 6 : 5,
    };
  });
}
const pctText = (p: number) => `${p.toFixed(p < 10 ? 1 : 0)}%`;
const pausedText = (u: Usage) => (u.paused ? `PAUSED: ${u.paused.resource ? LABELS[u.paused.resource] ?? u.paused.resource : u.paused.reason ?? 'unverified'}` : '');

/** `progress` 0..1 scales the bar fills (GIF animation); 1 = the real values. */
export function drawDashboard(u: Usage | null, o: DrawOptions, progress = 1): Canvas {
  const list = u ? rows(u) : [];
  const c = new Canvas(o.width, dashboardHeight(list.length), PALETTES[o.theme], 1);
  const inner = o.width - 2 * PAD;
  c.text(PAD, 20, 'Free tier this cycle', 2, S, true);
  if (!u) {
    c.text(PAD, TOP, 'Usage unavailable right now.', 7, S);
    c.text(PAD, c.height - 24, `checked ${stamp(o.now)}`, 3, S);
    return c;
  }
  c.text(PAD, 46, `${ymd(u.cycle?.start)} -> resets ${ymd(u.cycle?.next_reset)}`, 3, S);
  list.forEach((r, i) => {
    const y = TOP + i * ROW;
    c.text(PAD, y, r.label, 2, S);
    const full = `${r.value}  ${pctText(r.pct)}`;
    const value = textWidth(r.label, S) + charWidth(S) * 2 + textWidth(full, S) <= inner ? full : r.value;
    c.text(o.width - PAD - textWidth(value, S), y, value, 3, S);
    c.fillRect(PAD, y + 20, inner, 12, 4);
    const w = Math.round((inner * r.pct * progress) / 100);
    c.fillRect(PAD, y + 20, r.pct > 0 && progress > 0 ? Math.max(w, 2) : 0, 12, r.colour);
  });
  const footY = c.height - 24;
  const x = c.text(PAD, footY, `updated ${stamp(o.now)}`, 3, S);
  const p = pausedText(u);
  if (p) c.text(x + charWidth(S) * 2, footY, p, 7, S, true);
  return c;
}

export async function renderPng(u: Usage | null, o: DrawOptions): Promise<Uint8Array> {
  return encodePng(drawDashboard(u, o));
}

export const GIF_STEPS = [0, 0.15, 0.35, 0.55, 0.75, 0.9, 1];
export function renderGif(u: Usage | null, o: DrawOptions): Uint8Array {
  if (!u) return encodeGif([drawDashboard(null, o)], [100]);
  const frames = GIF_STEPS.map((p) => drawDashboard(u, o, p));
  return encodeGif(frames, GIF_STEPS.map((p) => (p === 1 ? 300 : 8)));
}

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** Script-free HTML view for iframes (web pages only; email clients strip iframes). */
export function renderHtml(u: Usage | null, o: DrawOptions, refreshSeconds = 60): string {
  const p = PALETTES[o.theme].map(HEX);
  const colour = [p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7]];
  const body = !u
    ? `<p style="color:${p[7]}">Usage unavailable right now.</p>`
    : `<p style="color:${p[3]};margin:0 0 12px">${esc(`${ymd(u.cycle?.start)} → resets ${ymd(u.cycle?.next_reset)}`)}</p>` +
      rows(u).map((r) => `<div style="margin:0 0 12px"><div style="display:flex;justify-content:space-between;gap:12px"><b>${esc(r.label)}</b><span style="color:${p[3]}">${esc(`${r.value} · ${pctText(r.pct)}`)}</span></div>` +
        `<div style="background:${p[4]};height:10px;border-radius:5px;overflow:hidden;margin-top:4px"><div style="background:${colour[r.colour]};height:10px;width:${r.pct > 0 ? Math.max(r.pct, 0.5).toFixed(2) : 0}%"></div></div></div>`).join('') +
      (u.paused ? `<p style="color:${p[7]};font-weight:bold">${esc(pausedText(u))}</p>` : '');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="${refreshSeconds}">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>Free tier usage</title></head>` +
    `<body style="margin:0;padding:${PAD}px;background:${p[1]};color:${p[2]};font:14px/1.4 system-ui,-apple-system,'Segoe UI',sans-serif">` +
    `<h2 style="margin:0 0 4px;font-size:18px">Free tier this cycle</h2>${body}` +
    `<p style="color:${p[3]};font-size:12px;margin:8px 0 0">updated ${esc(stamp(o.now))}</p></body></html>`;
}
