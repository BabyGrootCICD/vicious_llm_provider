// GET /health (Makers Edge Function). Liveness only: no secrets, no provider state, no inference.
export function onRequestGet() {
  return new Response(JSON.stringify({ status: 'ok', service: 'zero-cost-serverless-llm' }), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
