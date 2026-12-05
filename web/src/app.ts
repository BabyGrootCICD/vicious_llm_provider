// Private chat page for the zero-cost gateway (compiled to web/build/app.js by `npm run web:build`). Talks only to /api/* on this origin (the Pages
// Function proxy adds the gateway token). Chats and settings live in localStorage.
'use strict';

const $ = (id: string): any => document.getElementById(id);
const DEFAULT_MODEL = 'deepseek-v4-flash';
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
let settings = { system: 'Answer concisely. Ask at most 2 questions.', maxTokens: 512, think: false, ...store.load('zc.settings', {}) };
let chats = store.load('zc.chats', []);
let currentId = store.load('zc.current', null);
let model = DEFAULT_MODEL;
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
  const meta = m.usage ? el('div', { class: 'meta', text: `${nf.format(m.usage.total_tokens)} tokens (${nf.format(m.usage.prompt_tokens ?? 0)} in · ${nf.format(m.usage.completion_tokens ?? 0)} out)${m.finish === 'length' ? ' · cut off at max tokens' : ''}` }) : null;
  return el('div', { class: `msg ${m.role}${m.error ? ' error' : ''}` }, el('div', { class: 'who', text: m.role === 'user' ? 'You' : m.error ? 'Error' : 'Assistant' }), body, meta);
}

function renderMessages() {
  const box = $('messages');
  box.textContent = '';
  const c = current();
  if (!c || c.messages.length === 0) {
    box.append(el('div', { class: 'empty', text: 'Start a conversation. Replies come from the free-tier DeepSeek V4 Flash model.' }));
    return;
  }
  for (const m of c.messages) box.append(messageNode(m));
  box.scrollTop = box.scrollHeight;
}

function render() { renderList(); renderMessages(); }

// ---- sending ------------------------------------------------------------------------------
function buildRequest(c) {
  const messages = [];
  if (settings.system.trim()) messages.push({ role: 'system', content: settings.system.trim() });
  for (const m of c.messages) if (!m.error && !m.pending && (m.role === 'user' || m.role === 'assistant')) messages.push({ role: m.role, content: m.content });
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
  const reply: any = { role: 'assistant', content: '', reasoning: '', pending: true };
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
      body: JSON.stringify(buildRequest(c)),
      signal: controller.signal,
    });
    if (!res.ok) {
      let body = null;
      try { body = await res.json(); } catch { /* not JSON */ }
      throw new Error(errorText(res, body));
    }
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
  }
}

// ---- wiring -------------------------------------------------------------------------------
function init() {
  $('set-system').value = settings.system;
  $('set-max').value = settings.maxTokens;
  $('set-think').checked = settings.think;
  const persist = () => {
    settings = { system: $('set-system').value, maxTokens: Number($('set-max').value) || 512, think: $('set-think').checked };
    store.save('zc.settings', settings);
  };
  for (const id of ['set-system', 'set-max', 'set-think']) $(id).addEventListener('change', persist);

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
  setInterval(() => { if (!document.hidden) refreshUsage(); }, 60_000);
  api('models').then(({ res, body }) => { if (res.ok && body?.data?.[0]?.id) model = body.data[0].id; }).catch(() => {});
}

init();
