// GET /v1/models (Makers Cloud Function). Lists only models with at least one admitted route.
import { handleModels } from '../../src/gateway.ts';
import { depsFromContext } from '../../src/runtime.ts';

export async function onRequest(context: { request: Request; env?: Record<string, string> }): Promise<Response> {
  return handleModels(context.request, await depsFromContext(context));
}
