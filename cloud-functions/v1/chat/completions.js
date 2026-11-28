// POST /v1/chat/completions (Makers Cloud Function, Node.js runtime).
// Runs in Cloud Functions rather than Edge Functions: up to 120 s duration and 6 MB bodies,
// while Edge Functions have a 200 ms CPU limit per execution.
import { handleChat } from '../../../src/gateway.js';
import { depsFromContext } from '../../../src/runtime.js';

export async function onRequest(context) {
  return handleChat(context.request, await depsFromContext(context));
}
