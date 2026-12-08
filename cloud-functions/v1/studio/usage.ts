// GET|POST /v1/studio/usage (Makers Cloud Function): Cloud Studio GPU-minute ledger.
// GET for the chat page; POST {"minutes": n} is the workspace watchdog's heartbeat.
import { handleStudioUsage } from '../../../src/gateway.ts';
import { depsFromContext } from '../../../src/runtime.ts';

export async function onRequest(context: { request: Request; env?: Record<string, string> }): Promise<Response> {
  return handleStudioUsage(context.request, await depsFromContext(context));
}
