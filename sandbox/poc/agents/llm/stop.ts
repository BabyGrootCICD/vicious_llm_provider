// POST /llm/stop: kill this conversation's sandbox instance now (frees the memory-time quota).
export async function onRequest(context: any): Promise<Response> {
  const key = context?.env?.SANDBOX_API_KEY ?? (globalThis as any).process?.env?.SANDBOX_API_KEY ?? '';
  if (!key || context.request.headers.get('authorization') !== `Bearer ${key}`) {
    return new Response(JSON.stringify({ error: { code: 'invalid_api_key' } }), { status: 401, headers: { 'content-type': 'application/json' } });
  }
  try { await context.sandbox.kill(); } catch { /* already gone */ }
  return new Response(JSON.stringify({ stopped: true }), { headers: { 'content-type': 'application/json' } });
}
