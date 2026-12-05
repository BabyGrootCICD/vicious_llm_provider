// GET /health (Makers Cloud Function). Liveness only: no secrets, no provider state, no inference.
// It is a Cloud Function, not an Edge Function, so the project deploys no Edge Functions at all
// and edge executions stay at 0. The call still counts as one free-tier Cloud Function execution.
import { handleHealth } from '../src/gateway.ts';
import { depsFromContext } from '../src/runtime.ts';
import { countExecution } from '../src/free-tier.ts';

export async function onRequest(context: { request: Request; env?: Record<string, string> }): Promise<Response> {
  try {
    const deps = await depsFromContext(context);
    if (deps.store) await countExecution(deps, deps.clock());
  } catch { /* liveness must not depend on the ledger */ }
  return handleHealth();
}
