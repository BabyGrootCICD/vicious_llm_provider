// Private chat page for the zero-cost gateway (compiled to web/build/app.js by `npm run web:build`). Talks only to /api/* on this origin (the Pages
// Function proxy adds the gateway token). Chats and settings live in localStorage.
'use strict';

const $ = (id: string): any => document.getElementById(id);
const DEFAULT_MODEL = 'llama3.2-abliterate';
const STUDIO_URL = 'https://ide.cloud.tencent.com/';
const PROVIDERS = { studio: 'Cloud Studio GPU · llama3.2-abliterate', modal: 'Modal GPU · gemma-4-31b-heretic', tencent: 'Makers · DeepSeek V4 Flash', alibaba: 'Alibaba Model Studio' };
const LABELS = {
  model_tokens: 'Model tokens',
  cloud_executions: 'Cloud Function calls',
  edge_executions: 'Edge Function calls',
  kv_bytes: 'KV storage',
  blob_bytes: 'Blob storage',
};
const RENEWAL_REASONS = {
  renewed: 'Renewed: the new cycle has started and every resource is under its cap. Chat is back on.',
  not_paused: 'The gateway is not paused.',
  cycle_not_renewed: 'Not yet: the free tier renews at the next reset.',
  ledger_unavailable: 'The usage ledger could not be read; staying paused (fail closed).',
  flag_unreadable: 'The pause record could not be read; staying paused (fail closed).',
};

// ---- storage ----------------------------------------------------------------------------
const store = {
  load(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  },
  save(key, value) { localStorage.setItem(key, JSON.stringify(value)); },
};
let settings = { system: 'Answer concisely. Ask at most 2 questions.', maxTokens: 512, think: false, studioUrl: '', ...store.load('zc.settings', {}) };
let chats = store.load('zc.chats', []);
let currentId = store.load('zc.current', null);
let model = store.load('zc.model', DEFAULT_MODEL);
let studio: any = null;
let paused = false;
let controller = null;

const saveChats = () => { store.save('zc.chats', chats); store.save('zc.current', currentId); };
const current = () => chats.find((c) => c.id === currentId);

// ---- formatting ---------------------------------------------------------------------------
const nf = new Intl.NumberFormat();
function fmt(n, unit) {
  if (n === null || n === undefined) return '?';
  if (unit !== 'bytes') {
    if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
    if (n >= 1e4) return `${Math.round(n / 1e3)}k`;
    return nf.format(Math.round(n));
  }
  if (n >= 2 ** 30) return `${(n / 2 ** 30).toFixed(2)} GB`;
  if (n >= 2 ** 20) return `${(n / 2 ** 20).toFixed(1)} MB`;
  if (n >= 2 ** 10) return `${(n / 2 ** 10).toFixed(1)} KB`;
  return `${n} B`;
}
const day = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '?');

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else e.setAttribute(k, v);
  }
  for (const c of children) if (c) e.append(c);
  return e;
}

/** Plain text with ``` fenced code blocks; never innerHTML. */
function renderText(container, text) {
  container.textContent = '';
  const parts = text.split(/```/);
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      const body = part.replace(/^[\w+-]*\n/, '');
      container.append(el('pre', {}, el('code', { text: body })));
    } else if (part) {
      container.append(document.createTextNode(part));
    }
  });
}

// ---- API ----------------------------------------------------------------------------------
async function api(path: string, init?: RequestInit): Promise<{ res: Response; body: any }> {
  const res = await fetch(`/api/${path}`, { credentials: 'same-origin', ...init });
  let body = null;
  if (!(res.headers.get('content-type') ?? '').includes('event-stream')) {
    try { body = await res.json(); } catch { body = null; }
  }
  return { res, body };
}
const errorText = (res, body) => body?.error?.message ?? `${res.status} ${res.statusText}`;

// ---- usage panel --------------------------------------------------------------------------
async function refreshUsage() {
  let res, body;
  try { ({ res, body } = await api('usage')); } catch { $('cycle').textContent = 'usage unavailable (network)'; return; }
  if (!res.ok || !body?.resources) { $('cycle').textContent = `usage unavailable: ${errorText(res, body)}`; return; }
  $('cycle').textContent = `cycle ${day(body.cycle.start)} → resets ${day(body.cycle.next_reset)}`;
  if (body.safety_ratio) $('ratio').textContent = `${Math.round(body.safety_ratio * 100)}%`;
  if (body.policy_source) $('source').href = body.policy_source;

  const meters = $('meters');
  meters.textContent = '';
  for (const [key, r] of Object.entries(body.resources as Record<string, any>)) {
    const pct = r.used === null ? 100 : Math.min(100, (r.used / r.cap) * 100);
    const cls = r.exhausted ? 'bad' : pct >= 60 ? 'warn' : '';
    const fill = el('div', { class: `fill ${cls}` });
    fill.style.width = `${Math.max(pct, r.used > 0 ? 1 : 0)}%`;
    meters.append(el('div', { class: 'meter', title: r.metering ?? '' },
      el('div', { class: 'label' }, el('b', { text: LABELS[key] ?? key }), el('span', { text: `${fmt(r.used, r.unit)} / ${fmt(r.cap, r.unit)}` })),
      el('div', { class: 'bar', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': String(r.cap), 'aria-valuenow': String(r.used ?? r.cap), 'aria-label': LABELS[key] ?? key }, fill),
      el('div', { class: 'sub', text: `${pct.toFixed(pct < 10 ? 1 : 0)}% of cap · official ${fmt(r.official_limit, r.unit)}${r.period === 'monthly' ? '/month' : ''} · ${r.metering ?? ''}` }),
    ));
  }

  paused = Boolean(body.paused);
  $('paused').hidden = !paused;
  if (paused) {
    const p = body.paused;
    $('paused-text').textContent = p.resource
      ? `${LABELS[p.resource] ?? p.resource} reached its free-tier cap. Next reset ${day(p.next_reset)}.`
      : `Usage could not be verified (${p.reason}).`;
  }
  $('send').disabled = paused || Boolean(controller);
}

// ---- Cloud Studio GPU -----------------------------------------------------------------------
// The free GPU workspace has no API: "Start GPU" opens Cloud Studio, where it is started by hand.
// Its watchdog stops it after the idle time and at the monthly cap, and reports minutes here.
async function refreshStudio() {
  let res, body;
  try { ({ res, body } = await api('studio')); } catch { res = null; }
  studio = res?.ok ? body : null;
  const dot = $('studio-dot');
  const start = $('studio-start');
  start.href = settings.studioUrl || STUDIO_URL;
  if (!studio) {
    dot.className = 'dot';
    $('studio-state').textContent = res ? `status unavailable: ${errorText(res, body)}` : 'status unavailable (network)';
    $('studio-minutes').textContent = '';
    $('search').disabled = true;
    return;
  }
  dot.className = `dot ${studio.exhausted ? 'bad' : studio.running ? 'on' : ''}`;
  $('studio-state').textContent = studio.exhausted
    ? '· monthly cap reached: stays off until next month'
    : studio.running
      ? `· running (stops after ${studio.idle_stop_minutes} idle min)`
      : '· stopped: replies come from DeepSeek, web search unavailable';
  $('studio-minutes').textContent = `${nf.format(studio.minutes_used)} / ${nf.format(studio.minutes_cap)} min this month (${studio.month}, Beijing time) · free ${nf.format(studio.free_minutes)} min; Tencent bills beyond that`;
  start.classList.toggle('disabled', Boolean(studio.exhausted));
  start.setAttribute('aria-disabled', String(Boolean(studio.exhausted)));
  $('search').disabled = !studio.running;
  if (!studio.running) $('search').checked = false;
}

async function checkRenewal() {
  $('renewal').disabled = true;
  $('renewal-result').textContent = 'Checking…';
  try {
    const { res, body } = await api('renewal-check', { method: 'POST' });
    if (!res.ok) { $('renewal-result').textContent = errorText(res, body); return; }
    const reason = body.reason?.startsWith('still_over_cap:')
      ? `Still over the cap: ${LABELS[body.reason.split(':')[1]] ?? body.reason}.`
      : RENEWAL_REASONS[body.reason] ?? body.reason;
    $('renewal-result').textContent = body.renewed || body.reason === 'not_paused' ? reason : `${reason} Next reset: ${day(body.next_reset)}.`;
  } catch {
    $('renewal-result').textContent = 'Network error.';
  } finally {
    $('renewal').disabled = false;
    await refreshUsage();
  }
}

// ---- chats --------------------------------------------------------------------------------
function newChat() {
  const c = { id: crypto.randomUUID(), title: 'New chat', messages: [], updated: Date.now() };
  chats.unshift(c);
  currentId = c.id;
  saveChats();
  render();
  $('input').focus();
}

function renderList() {
  const list = $('chat-list');
  list.textContent = '';
  for (const c of chats) {
    const open = el('button', { class: 'open', type: 'button', text: c.title, title: c.title });
    open.onclick = () => { currentId = c.id; saveChats(); render(); };
    const del = el('button', { class: 'del', type: 'button', text: '×', 'aria-label': `Delete ${c.title}` });
    del.onclick = () => {
      if (!confirm(`Delete "${c.title}"?`)) return;
      chats = chats.filter((x) => x.id !== c.id);
      if (currentId === c.id) currentId = chats[0]?.id ?? null;
      saveChats();
      render();
    };
    list.append(el('li', { class: c.id === currentId ? 'active' : '' }, open, del));
  }
}

function messageNode(m) {
  const body = el('div', { class: 'body' });
  if (m.reasoning) {
    const d = el('details', { class: 'reasoning' }, el('summary', { text: 'Reasoning' }), el('div', { text: m.reasoning }));
    body.append(d);
  }
  const text = el('div');
  renderText(text, m.content || (m.pending ? '…' : ''));
  body.append(text);
  const parts = [];
  if (m.provider) parts.push(`via ${PROVIDERS[m.provider] ?? m.provider}`);
  if (m.searched) parts.push(m.provider === 'studio' ? 'web search' : 'web search unavailable (GPU stopped)');
  if (m.usage) parts.push(`${nf.format(m.usage.total_tokens)} tokens (${nf.format(m.usage.prompt_tokens ?? 0)} in · ${nf.format(m.usage.completion_tokens ?? 0)} out)`);
  if (m.finish === 'length') parts.push('cut off at max tokens');
  const meta = parts.length ? el('div', { class: 'meta', text: parts.join(' · ') }) : null;
  return el('div', { class: `msg ${m.role}${m.error ? ' error' : ''}` }, el('div', { class: 'who', text: m.role === 'user' ? 'You' : m.error ? 'Error' : 'Assistant' }), body, meta);
}

function renderMessages() {
  const box = $('messages');
  box.textContent = '';
  const c = current();
  if (!c || c.messages.length === 0) {
    box.append(el('div', { class: 'empty', text: 'Start a conversation. While the Cloud Studio GPU runs, replies come from llama3.2-abliterate (tick Web search to search first); otherwise from the free-tier DeepSeek V4 Flash.' }));
    return;
  }
  for (const m of c.messages) box.append(messageNode(m));
  box.scrollTop = box.scrollHeight;
}

function render() { renderList(); renderMessages(); }

// ---- sending ------------------------------------------------------------------------------
function buildRequest(c, search = false) {
  const messages = [];
  if (settings.system.trim()) messages.push({ role: 'system', content: settings.system.trim() });
  for (const m of c.messages) if (!m.error && !m.pending && (m.role === 'user' || m.role === 'assistant')) messages.push({ role: m.role, content: m.content });
  // studio/proxy.py runs SearXNG for a last user message that starts with /search.
  const last = messages[messages.length - 1];
  if (search && last?.role === 'user') last.content = `/search ${last.content}`;
  const body: any = { model, messages, stream: true, max_tokens: Math.min(2048, Math.max(16, Number(settings.maxTokens) || 512)) };
  if (settings.think) body.thinking = { type: 'enabled' };
  return body;
}

async function readSse(res, onEvent) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try { onEvent(JSON.parse(data)); } catch { /* ignore keep-alives */ }
    }
  }
}

async function send(text) {
  let c = current();
  if (!c) { newChat(); c = current(); }
  if (c.messages.length === 0) c.title = text.slice(0, 48);
  c.messages.push({ role: 'user', content: text });
  const search = Boolean($('search').checked && studio?.running);
  const reply: any = { role: 'assistant', content: '', reasoning: '', pending: true, searched: Boolean($('search').checked) };
  c.messages.push(reply);
  c.updated = Date.now();
  saveChats();
  render();

  controller = new AbortController();
  $('send').disabled = true;
  $('stop').hidden = false;
  const box = $('messages');
  const node = () => box.lastElementChild;
  const repaint = () => { node().replaceWith(messageNode(reply)); box.scrollTop = box.scrollHeight; };
  try {
    const res = await fetch('/api/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(buildRequest(c, search)),
      signal: controller.signal,
    });
    if (!res.ok) {
      let body = null;
      try { body = await res.json(); } catch { /* not JSON */ }
      throw new Error(errorText(res, body));
    }
    reply.provider = res.headers.get('x-zero-cost-provider') || undefined;
    let last = 0;
    await readSse(res, (ev) => {
      const ch = ev.choices?.[0];
      if (ch?.delta?.content) reply.content += ch.delta.content;
      if (ch?.delta?.reasoning_content) reply.reasoning += ch.delta.reasoning_content;
      if (ch?.finish_reason) reply.finish = ch.finish_reason;
      if (ev.usage) reply.usage = ev.usage;
      if (Date.now() - last > 50) { last = Date.now(); repaint(); }
    });
  } catch (e) {
    if (e.name === 'AbortError') reply.content += reply.content ? '\n[stopped]' : '[stopped]';
    else { reply.error = true; reply.content = String(e.message || e); }
  } finally {
    reply.pending = false;
    if (!reply.reasoning) delete reply.reasoning;
    controller = null;
    $('stop').hidden = true;
    saveChats();
    render();
    await refreshUsage();
    await refreshStudio();
  }
}

function fillModels(ids) {
  const sel = $('model');
  sel.textContent = '';
  for (const id of ids) sel.append(el('option', { value: id, text: id }));
  if (!ids.includes(model)) model = ids[0] ?? DEFAULT_MODEL;
  sel.value = model;
}

// ---- wiring -------------------------------------------------------------------------------
function init() {
  $('set-system').value = settings.system;
  $('set-max').value = settings.maxTokens;
  $('set-think').checked = settings.think;
  $('set-studio-url').value = settings.studioUrl;
  const persist = () => {
    const url = $('set-studio-url').value.trim();
    settings = { system: $('set-system').value, maxTokens: Number($('set-max').value) || 512, think: $('set-think').checked, studioUrl: /^https:\/\//.test(url) ? url : '' };
    store.save('zc.settings', settings);
    $('studio-start').href = settings.studioUrl || STUDIO_URL;
  };
  for (const id of ['set-system', 'set-max', 'set-think', 'set-studio-url']) $(id).addEventListener('change', persist);
  $('model').addEventListener('change', () => { model = $('model').value; store.save('zc.model', model); });

  $('new-chat').onclick = newChat;
  $('usage-refresh').onclick = refreshUsage;
  $('renewal').onclick = checkRenewal;
  $('stop').onclick = () => controller?.abort();
  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('input').value.trim();
    if (!text || controller || paused) return;
    $('input').value = '';
    send(text);
  });
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('composer').requestSubmit(); }
  });

  if (!current()) currentId = chats[0]?.id ?? null;
  render();
  refreshUsage();
  refreshStudio();
  setInterval(() => { if (!document.hidden) { refreshUsage(); refreshStudio(); } }, 60_000);
  // A workspace being started by hand shows up within a minute; poll faster after a click.
  $('studio-start').addEventListener('click', () => { for (const s of [45, 90, 150, 240]) setTimeout(refreshStudio, s * 1000); });
  fillModels([model]);
  api('models').then(({ res, body }) => { if (res.ok && body?.data?.length) fillModels(body.data.map((m) => m.id)); }).catch(() => {});
}

init();
