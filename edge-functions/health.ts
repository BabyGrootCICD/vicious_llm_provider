// GET /health (Makers Edge Function). Liveness only: no secrets, no provider state, no inference.
// Deliberately self-contained (no imports): Edge Functions run in a V8 isolate with a 200 ms CPU limit.
export function onRequestGet(): Response {
  return new Response(JSON.stringify({ status: 'ok', service: 'zero-cost-serverless-llm' }), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
