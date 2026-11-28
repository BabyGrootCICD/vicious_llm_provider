#!/usr/bin/env node
// Zero-spend cost guard (READ-ONLY). Uses the auditor CAM key created by
// infra/terraform/tencent-guardrails (ZC_AUDITOR_SECRET_ID / ZC_AUDITOR_SECRET_KEY).
//
// PASS only if ALL of these hold right now:
//   1. Every EdgeOne/Makers plan on the account is `plan-free` with AutoRenewal = false.
//   2. Every zone is bound to such a plan (no zone on a paid plan).
//   3. Month-to-date bill (all products) is exactly 0.
// Any API error, missing data, or unready bill => FAIL (unknown billing = deny).
//
// Usage: node scripts/cost-guard.js [--json] [--kill]
//   --kill  on FAIL, delete the Makers project directly via the Makers API (deployer key:
//           ZC_DEPLOYER_SECRET_ID / ZC_DEPLOYER_SECRET_KEY, ZC_MAKERS_ZONE_ID, ZC_PROJECT_NAME).
//           Works without Terraform state, so it also runs from the scheduled CI workflow.
//           Run `scripts/iac.sh apply` later to recreate it once the cause is fixed.
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { callTencent } from './lib/tencent-api.js';

// Makers only answers in ap-singapore for overseas zones (other regions -> UnsupportedRegion; verified 2026-11-28).
export const MAKERS_API = { service: 'makers', version: '2026-11-13', region: 'ap-singapore' };

/** Delete the gateway's Makers project(s) by exact name. Stops all consumption; reversible via Terraform. */
export async function emergencyStop({ env = process.env, fetchImpl, now = Date.now() } = {}) {
  const cred = { secretId: env.ZC_DEPLOYER_SECRET_ID, secretKey: env.ZC_DEPLOYER_SECRET_KEY, fetchImpl, now, ...MAKERS_API };
  const zone = env.ZC_MAKERS_ZONE_ID;
  const name = env.ZC_PROJECT_NAME || 'zero-cost-serverless-llm';
  if (!cred.secretId || !cred.secretKey || !zone) throw new Error('emergency stop needs ZC_DEPLOYER_SECRET_ID/KEY and ZC_MAKERS_ZONE_ID');
  const r = await callTencent({ ...cred, action: 'DescribeProjects', params: { ZoneId: zone, Limit: 100 } });
  const targets = (r.Projects ?? []).filter((p) => p.Name === name);
  for (const p of targets) await callTencent({ ...cred, action: 'DeleteProject', params: { ZoneId: zone, ProjectId: p.ProjectId } });
  return targets.map((p) => p.ProjectId);
}

function monthRange(now) {
  const d = new Date(now);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const last = new Date(Date.UTC(y, d.getUTCMonth() + 1, 0)).getUTCDate();
  return { BeginTime: `${y}-${m}-01 00:00:00`, EndTime: `${y}-${m}-${String(last).padStart(2, '0')} 23:59:59` };
}

function toCost(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

/** Pure evaluation of API results (unit-tested). */
export function evaluate({ plans, zones, bill }) {
  const problems = [];
  if (!Array.isArray(plans) || plans.length === 0) problems.push('no plans returned (cannot prove Free plan)');
  for (const p of plans ?? []) {
    if (p.PlanType !== 'plan-free') problems.push(`plan ${p.PlanId} is ${p.PlanType}, not plan-free`);
    if (p.AutoRenewal !== false) problems.push(`plan ${p.PlanId} auto-renewal is not off`);
  }
  const freePlanIds = new Set((plans ?? []).filter((p) => p.PlanType === 'plan-free').map((p) => p.PlanId));
  for (const z of zones ?? []) {
    const ids = (z.Resources ?? []).map((r) => r.PlanId ?? r.Id).filter(Boolean);
    if (ids.length === 0 || !ids.every((id) => freePlanIds.has(id))) problems.push(`zone ${z.ZoneId} is not bound only to a free plan`);
  }
  if (!bill) problems.push('bill unavailable');
  else {
    if (bill.Ready !== 1) problems.push('month-to-date bill not ready (unknown => deny)');
    const total = toCost(bill.SummaryTotal?.RealTotalCost ?? (bill.SummaryOverview ?? []).reduce((s, x) => s + toCost(x.RealTotalCost), 0));
    if (!Number.isFinite(total)) problems.push('bill total unreadable');
    else if (total > 0) problems.push(`month-to-date spend is ${total} (must be exactly 0)`);
  }
  return { ok: problems.length === 0, problems };
}

export async function runCostGuard({ env = process.env, fetchImpl, now = Date.now() } = {}) {
  const cred = { secretId: env.ZC_AUDITOR_SECRET_ID, secretKey: env.ZC_AUDITOR_SECRET_KEY, fetchImpl, now };
  if (!cred.secretId || !cred.secretKey) return { ok: false, problems: ['auditor credentials missing (ZC_AUDITOR_SECRET_ID / ZC_AUDITOR_SECRET_KEY)'] };
  try {
    const [plansR, zonesR, bill] = await Promise.all([
      callTencent({ ...cred, service: 'teo', version: '2022-09-01', action: 'DescribePlans', params: { Limit: 100 } }),
      callTencent({ ...cred, service: 'teo', version: '2022-09-01', action: 'DescribeZones', params: { Limit: 100 } }),
      callTencent({ ...cred, service: 'billing', version: '2018-07-09', action: 'DescribeBillSummaryByProduct', params: monthRange(now) }),
    ]);
    return evaluate({ plans: plansR.Plans, zones: zonesR.Zones, bill });
  } catch (e) {
    return { ok: false, problems: [`API error (unknown billing => deny): ${e.message}`] };
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const r = await runCostGuard();
  if (args.includes('--json')) process.stdout.write(JSON.stringify(r) + '\n');
  else {
    console.log(r.ok ? 'COST GUARD PASS: free plan only, auto-renew off, month-to-date spend 0' : 'COST GUARD FAIL');
    for (const p of r.problems) console.log(`  - ${p}`);
  }
  if (!r.ok && args.includes('--kill')) {
    try {
      const ids = await emergencyStop();
      console.log(`EMERGENCY STOP: deleted Makers project(s) ${ids.join(', ') || '(none found)'}`);
      process.exit(2);
    } catch (e) {
      console.log(`EMERGENCY STOP FAILED: ${e.message}`);
      process.exit(3);
    }
  }
  process.exit(r.ok ? 0 : 1);
}
