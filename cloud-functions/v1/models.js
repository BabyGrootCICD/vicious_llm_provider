// GET /v1/models (Makers Cloud Function). Lists only models with at least one admitted route.
import { handleModels } from '../../src/gateway.js';
import { depsFromContext } from '../../src/runtime.js';

export async function onRequest(context) {
  return handleModels(context.request, await depsFromContext(context));
}
