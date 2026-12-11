// POST /llm: OpenAI-style chat completion served by llama.cpp inside the Makers Sandbox
// (Free plan: quota exhaustion suspends the sandbox; no fees). PoC only, not routed by the
// gateway until sandbox/README.md's gate passes.
//
// Callers send `Authorization: Bearer $SANDBOX_API_KEY` and a fixed `Makers-Conversation-Id`
// (e.g. zc-llm-warm-1) so requests reuse the same warm instance instead of a cold download.
import { PORT, SETUP_SH } from './_setup.ts';

const MAX_TOKENS = 512;
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
const fail = (status: number, code: string, message = code) => json(status, { error: { code, message, type: 'sandbox_error' } });

type Run = { stdout: string; stderr: string; exitCode: number };
/** commands.run may throw on a non-zero exit (E2B style) or return it: normalise both. */
async function run(sandbox: any, cmd: string, timeout: number): Promise<Run> {
  try {
    const r = await sandbox.commands.run(cmd, { timeout });
    return { stdout: r?.stdout ?? '', stderr: r?.stderr ?? '', exitCode: r?.exitCode ?? 0 };
  } catch (e: any) {
    return { stdout: e?.stdout ?? '', stderr: e?.stderr ?? String(e?.message ?? e), exitCode: e?.exitCode ?? 1 };
  }
}

function keyOf(context: any): string {
  return context?.env?.SANDBOX_API_KEY ?? (globalThis as any).process?.env?.SANDBOX_API_KEY ?? '';
}

function sameKey(a: string, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function onRequest(context: any): Promise<Response> {
  const { request, sandbox } = context;
  const key = keyOf(context);
  if (!key) return fail(503, 'not_configured', 'SANDBOX_API_KEY is not set');
  if (!sameKey(request.headers.get('authorization') ?? '', `Bearer ${key}`)) return fail(401, 'invalid_api_key');
  if (request.method !== 'POST') return fail(405, 'method_not_allowed');

  let body: any;
  try { body = await request.json(); } catch { return fail(400, 'invalid_json'); }
  if (!Array.isArray(body?.messages) || body.messages.length === 0) return fail(400, 'messages_required');

  const t0 = Date.now();
  let cold = false;
  let info: unknown = null;
  if ((await run(sandbox, `curl -sf http://127.0.0.1:${PORT}/health`, 10)).exitCode !== 0) {
    cold = true;
    await sandbox.files.write('/tmp/zc-setup.sh', SETUP_SH);
    const s = await run(sandbox, 'bash /tmp/zc-setup.sh', 840);
    if (s.exitCode !== 0) return fail(503, 'sandbox_setup_failed', s.stderr.slice(-800));
    try { info = JSON.parse(s.stdout.trim().split('\n').pop() ?? 'null'); } catch { info = s.stdout.slice(-400); }
  }
  const t1 = Date.now();

  const req = {
    messages: body.messages,
    max_tokens: Math.min(Number(body.max_tokens ?? body.max_completion_tokens) || 256, MAX_TOKENS),
    temperature: typeof body.temperature === 'number' ? body.temperature : 0.7,
    stream: false,
  };
  await sandbox.files.write('/tmp/zc-req.json', JSON.stringify(req));
  const g = await run(sandbox, `curl -s -m 600 http://127.0.0.1:${PORT}/v1/chat/completions -H 'content-type: application/json' -d @/tmp/zc-req.json`, 620);
  const t2 = Date.now();
  if (g.exitCode !== 0) return fail(502, 'generation_failed', g.stderr.slice(-400));
  let out: any;
  try { out = JSON.parse(g.stdout); } catch { return fail(502, 'bad_llama_json', g.stdout.slice(0, 400)); }
  if (out?.error) return fail(502, 'llama_error', JSON.stringify(out.error).slice(0, 400));

  return json(200, { ...out, model: body.model ?? 'llama3.2-abliterate-1b', zc_sandbox: { cold, setup_ms: t1 - t0, gen_ms: t2 - t1, info, timings: out?.timings ?? null } });
}
