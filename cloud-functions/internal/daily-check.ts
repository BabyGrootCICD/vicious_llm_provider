// Daily scheduled self-check (edgeone.json "schedules"). Read-only: admission is already
// re-evaluated on every request, so this job only reports drift (stale/expired evidence,
// invalid policy) to the function logs. It returns coarse booleans only, never evidence.
import { depsFromContext, type Deps } from '../../src/runtime.ts';
import { dailyReport as coreDailyReport, type DailyReport } from '../../src/core.ts';
import { json } from '../../src/http.ts';
import { logEvent } from '../../src/log.ts';
import { countExecution } from '../../src/free-tier.ts';

export function dailyReport(deps: Deps, now = deps.clock()): DailyReport {
  const report = coreDailyReport({ policy: deps.policy, registry: deps.registry, evidence: deps.evidence, env: deps.env, ledger_configured: Boolean(deps.store), now });
  return { ...report, policy_ok: deps.policyOk && report.policy_ok };
}

export async function onRequest(context: { request: Request; env?: Record<string, string> }): Promise<Response> {
  const deps = await depsFromContext(context);
  if (deps.store) await countExecution(deps, deps.clock()); // a scheduled call is still a free-tier execution
  const report = dailyReport(deps);
  logEvent({ event: 'daily_check', status: report.policy_ok ? 200 : 503, reason: `admitted=${report.admitted_routes} denied=${report.denied_routes}` });
  return json(200, report);
}
