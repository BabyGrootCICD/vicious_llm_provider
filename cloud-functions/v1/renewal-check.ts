// POST /v1/renewal-check (Makers Cloud Function). Resumes a paused gateway, but only once a new
// free-tier cycle has started and every resource reads below its cap (decided in Rust).
import { handleRenewalCheck } from '../../src/gateway.ts';
import { depsFromContext } from '../../src/runtime.ts';

export async function onRequest(context: { request: Request; env?: Record<string, string> }): Promise<Response> {
  return handleRenewalCheck(context.request, await depsFromContext(context));
}
