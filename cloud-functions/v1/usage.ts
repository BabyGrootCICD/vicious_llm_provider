// GET /v1/usage (Makers Cloud Function). Every free-tier resource against its cap, the current
// cycle and the pause state. Authenticated; reachable while the gateway is paused.
import { handleUsage } from '../../src/gateway.ts';
import { depsFromContext } from '../../src/runtime.ts';

export async function onRequest(context: { request: Request; env?: Record<string, string> }): Promise<Response> {
  return handleUsage(context.request, await depsFromContext(context));
}
