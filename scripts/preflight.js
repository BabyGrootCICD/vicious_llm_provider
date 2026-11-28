#!/usr/bin/env node
// Deployment preflight. Exits 1 unless EVERY zero-cost gate passes.
// Neither provider exposes an API for free-plan / free-quota-only state, so this checks
// operator-recorded evidence (config/provider-evidence.json) plus, with --online,
// that the official pricing pages still state the assumptions this repo relies on.
//
// Usage: node scripts/preflight.js [--online] [--evidence path]
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  validatePolicy, checkTencentEvidence, checkAlibabaAccount, checkAlibabaModelEvidence,
} from '../src/policy.js';
import { runCostGuard } from './cost-guard.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function readJson(p) {
  return JSON.parse(await readFile(p, 'utf8'));
}

export function htmlToText(html) {
  return html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
}

export async function checkPricingPages(watch, fetchImpl = globalThis.fetch) {
  const problems = [];
  for (const page of watch.pages) {
    let text;
    try {
      const res = await fetchImpl(page.url, { headers: { 'user-agent': 'zero-cost-preflight/1.0' }, signal: AbortSignal.timeout(20000) });
      if (!res.ok) { problems.push(`${page.url}: HTTP ${res.status}`); continue; }
      text = htmlToText(await res.text());
    } catch (e) {
      problems.push(`${page.url}: fetch failed (${e.message})`);
      continue;
    }
    for (const phrase of page.required ?? []) if (!text.includes(phrase)) problems.push(`${page.url}: missing "${phrase}"`);
    for (const phrase of page.forbidden ?? []) if (text.includes(phrase)) problems.push(`${page.url}: contains "${phrase}"`);
  }
  return problems;
}

export async function runPreflight({ root = ROOT, evidencePath, online = false, fetchImpl, now = Date.now(), env = process.env } = {}) {
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok, detail });

  const policy = await readJson(path.join(root, 'config/policy.json'));
  const pv = validatePolicy(policy);
  add('policy is zero-cost and deny-by-default', pv.ok, pv.errors.join('; '));

  const registry = await readJson(path.join(root, 'config/model-registry.json'));
  const regErrors = [];
  for (const m of registry.models ?? []) {
    for (const r of m.routes ?? []) {
      const allowed = policy.providers?.[r.provider]?.allowed_models ?? [];
      if (!allowed.includes(r.upstream)) regErrors.push(`${m.id} -> ${r.provider}:${r.upstream} not in allowed_models`);
    }
  }
  add('model registry routes are allowlisted', regErrors.length === 0, regErrors.join('; '));

  const eo = await readJson(path.join(root, 'edgeone.json'));
  const eoErrors = [];
  if (eo.agents) eoErrors.push('agents must not be configured (Agents/Sandbox consume separate quota)');
  // Makers builder (2026-11-28): cloudFunctions.nodejs.maxDuration is deprecated -> cloudFunctions.maxDuration.
  for (const [k, md] of [['cloudFunctions.maxDuration', eo.cloudFunctions?.maxDuration], ['cloudFunctions.nodejs.maxDuration', eo.cloudFunctions?.nodejs?.maxDuration]]) {
    if (md !== undefined && !(md >= 10 && md <= 120)) eoErrors.push(`${k} must be 10-120`);
  }
  add('edgeone.json stays within Free plan features', eoErrors.length === 0, eoErrors.join('; '));

  let evidence = null;
  const ep = evidencePath ?? path.join(root, 'config/provider-evidence.json');
  try {
    evidence = await readJson(ep);
    add('provider evidence file present', evidence?.schema_version === 1, evidence?.schema_version === 1 ? '' : 'schema_version must be 1');
  } catch {
    add('provider evidence file present', false, `${path.relative(root, ep)} not found (copy config/provider-evidence.example.json; see docs/REGISTRATION.md)`);
  }

  const t = checkTencentEvidence(evidence?.tencent, now, policy);
  add('Tencent Makers: Free plan, no auto-renew, no card or a capped card only, fresh attestation', !t, t ?? '');

  if (policy.providers?.alibaba?.enabled) {
    const a = checkAlibabaAccount(evidence?.alibaba, now);
    add('Alibaba account: dedicated, no arrears, Singapore, fresh attestation', !a, a ?? '');
    for (const model of policy.providers.alibaba.allowed_models) {
      const m = a ? 'account_check_failed' : checkAlibabaModelEvidence(evidence.alibaba.models.find((x) => x.model === model), evidence.alibaba, now);
      add(`Alibaba model ${model}: Free Quota Only effective, unexpired, custom-scoped key`, !m, m ?? '');
    }
  } else {
    add('Alibaba fallback disabled (no evidence required)', true);
  }

  if (online) {
    const watch = await readJson(path.join(root, 'config/pricing-watch.json'));
    const problems = await checkPricingPages(watch, fetchImpl);
    add('official pricing pages still match zero-cost assumptions', problems.length === 0, problems.join('; '));
  } else {
    add('official pricing pages still match zero-cost assumptions', false, 'not checked: run with --online');
  }

  // Live zero-spend check. Mandatory once a card is bound (Tencent cannot then guarantee 0 by itself).
  const cardBound = evidence?.tencent?.payment_method_bound === true;
  const haveAuditor = Boolean(env.ZC_AUDITOR_SECRET_ID && env.ZC_AUDITOR_SECRET_KEY);
  if (cardBound || haveAuditor) {
    if (!online) add('cost guard: free plan only, auto-renew off, month-to-date spend 0', false, 'not checked: run with --online');
    else {
      const g = await runCostGuard({ env, fetchImpl, now });
      add('cost guard: free plan only, auto-renew off, month-to-date spend 0', g.ok, g.problems.join('; '));
    }
  }

  return { ok: checks.every((c) => c.ok), checks };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const ei = args.indexOf('--evidence');
  const { ok, checks } = await runPreflight({ online: args.includes('--online'), evidencePath: ei >= 0 ? path.resolve(args[ei + 1]) : undefined });
  if (args.includes('--terraform')) {
    // hashicorp/external data source protocol: a flat JSON object of strings, exit 0.
    // The Terraform config turns ok != "true" into a failing precondition.
    process.stdout.write(JSON.stringify({ ok: String(ok), failed: checks.filter((c) => !c.ok).map((c) => c.name).join(' | ') }));
    process.exit(0);
  }
  for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? `\n      ${c.detail}` : ''}`);
  console.log(ok ? '\nPreflight passed.' : '\nPreflight FAILED: deployment blocked (fail closed).');
  process.exit(ok ? 0 : 1);
}
