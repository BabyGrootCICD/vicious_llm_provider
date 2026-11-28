// Daily scheduled self-check (edgeone.json "schedules"). Read-only: admission is already
// re-evaluated on every request, so this job only reports drift (stale/expired evidence,
// invalid policy) to the function logs. It returns coarse booleans only, never evidence.
import { depsFromContext } from '../../src/runtime.js';
import { admitProvider } from '../../src/policy.js';
import { json } from '../../src/http.js';
import { logEvent } from '../../src/log.js';

export function dailyReport(deps, now = deps.clock()) {
  const routes = (deps.registry.models ?? []).flatMap((m) => m.routes ?? []);
  const results = routes.map((r) => ({
    provider: r.provider,
    ...admitProvider({ provider: r.provider, model: r.upstream, policy: deps.policy, evidence: deps.evidence, env: deps.env, now }),
  }));
  return {
    policy_ok: deps.policyOk,
    ledger_configured: Boolean(deps.store),
    admitted_routes: results.filter((r) => r.admitted).length,
    denied_routes: results.filter((r) => !r.admitted).length,
  };
}

export async function onRequest(context) {
  const deps = await depsFromContext(context);
  const report = dailyReport(deps);
  logEvent({ event: 'daily_check', status: report.policy_ok ? 200 : 503, reason: `admitted=${report.admitted_routes} denied=${report.denied_routes}` });
  return json(200, report);
}
