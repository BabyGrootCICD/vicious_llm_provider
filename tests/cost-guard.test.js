import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, runCostGuard } from '../scripts/cost-guard.js';
import { signRequest } from '../scripts/lib/tencent-api.js';
import { runPreflight } from '../scripts/preflight.js';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validEvidence } from './helpers.js';

const FREE = { PlanId: 'edgeone-1', PlanType: 'plan-free', AutoRenewal: false };
const ZONE = { ZoneId: 'zone-1', Resources: [{ PlanId: 'edgeone-1' }] };
const BILL0 = { Ready: 1, SummaryTotal: { RealTotalCost: '0.00' } };

test('pass: free plan, auto-renew off, zone on free plan, spend 0', () => {
  assert.deepEqual(evaluate({ plans: [FREE], zones: [ZONE], bill: BILL0 }), { ok: true, problems: [] });
});

for (const [name, input] of [
  ['paid plan present', { plans: [FREE, { PlanId: 'p2', PlanType: 'plan-personal', AutoRenewal: false }], zones: [ZONE], bill: BILL0 }],
  ['auto-renew on', { plans: [{ ...FREE, AutoRenewal: true }], zones: [ZONE], bill: BILL0 }],
  ['auto-renew unknown', { plans: [{ ...FREE, AutoRenewal: undefined }], zones: [ZONE], bill: BILL0 }],
  ['no plans returned', { plans: [], zones: [ZONE], bill: BILL0 }],
  ['zone on another plan', { plans: [FREE], zones: [{ ZoneId: 'z', Resources: [{ PlanId: 'other' }] }], bill: BILL0 }],
  ['spend 0.01', { plans: [FREE], zones: [ZONE], bill: { Ready: 1, SummaryTotal: { RealTotalCost: '0.01' } } }],
  ['spend via overview', { plans: [FREE], zones: [ZONE], bill: { Ready: 1, SummaryOverview: [{ RealTotalCost: '0' }, { RealTotalCost: '3.2' }] } }],
  ['bill not ready', { plans: [FREE], zones: [ZONE], bill: { Ready: 0, SummaryTotal: { RealTotalCost: '0' } } }],
  ['bill unreadable', { plans: [FREE], zones: [ZONE], bill: { Ready: 1, SummaryTotal: { RealTotalCost: 'n/a' } } }],
  ['bill missing', { plans: [FREE], zones: [ZONE], bill: null }],
]) {
  test(`fail: ${name}`, () => assert.equal(evaluate(input).ok, false));
}

test('missing auditor credentials -> fail, no network', async () => {
  let called = false;
  const r = await runCostGuard({ env: {}, fetchImpl: async () => { called = true; } });
  assert.equal(r.ok, false);
  assert.equal(called, false);
});

test('API error -> fail closed', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ Response: { Error: { Code: 'AuthFailure.UnauthorizedOperation' } } }));
  const r = await runCostGuard({ env: { ZC_AUDITOR_SECRET_ID: 'IKIDx', ZC_AUDITOR_SECRET_KEY: 'k' }, fetchImpl });
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /unknown billing => deny/);
});

test('live-shaped responses route to the right APIs and pass', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const a = init.headers['x-tc-action'];
    seen.push(`${new URL(url).host}:${a}`);
    const R = a === 'DescribePlans' ? { Plans: [FREE] } : a === 'DescribeZones' ? { Zones: [ZONE] } : BILL0;
    return new Response(JSON.stringify({ Response: R }));
  };
  const r = await runCostGuard({ env: { ZC_AUDITOR_SECRET_ID: 'IKIDx', ZC_AUDITOR_SECRET_KEY: 'k' }, fetchImpl, now: Date.parse('2026-11-28T00:00:00Z') });
  assert.equal(r.ok, true, r.problems.join());
  assert.deepEqual(seen.sort(), ['billing.tencentcloudapi.com:DescribeBillSummaryByProduct', 'teo.tencentcloudapi.com:DescribePlans', 'teo.tencentcloudapi.com:DescribeZones']);
});

test('TC3 signature is deterministic and never embeds the secret key', () => {
  const h = signRequest({ secretId: 'IKIDabc', secretKey: 'SECRETKEY123', service: 'teo', host: 'teo.tencentcloudapi.com', action: 'DescribePlans', version: '2022-09-01', payload: '{}', timestamp: 1795000000 });
  const h2 = signRequest({ secretId: 'IKIDabc', secretKey: 'SECRETKEY123', service: 'teo', host: 'teo.tencentcloudapi.com', action: 'DescribePlans', version: '2022-09-01', payload: '{}', timestamp: 1795000000 });
  assert.equal(h.authorization, h2.authorization);
  assert.match(h.authorization, /^TC3-HMAC-SHA256 Credential=IKIDabc\/\d{4}-\d{2}-\d{2}\/teo\/tc3_request, SignedHeaders=content-type;host, Signature=[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(h), /SECRETKEY123/);
});

test('preflight: card bound => cost guard mandatory; failing guard blocks', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zc-cg-'));
  const ep = path.join(dir, 'e.json');
  const now = Date.parse('2026-11-28T12:00:00Z');
  const e = validEvidence(now);
  e.tencent.payment_method_bound = true;
  e.tencent.payment_card = { type: 'virtual', spend_limit_usd: 2, auto_top_up: false, verified_at: new Date(now - 3600e3).toISOString() };
  e.tencent.auto_payment = false;
  await writeFile(ep, JSON.stringify(e));
  const pages = async (url) => new Response('Features pause when quotas are exhausted 500,000 AllocationQuota.FreeTierOnly 90 days');
  const offline = await runPreflight({ evidencePath: ep, online: false, now, env: {} });
  assert.ok(offline.checks.some((c) => c.name.startsWith('cost guard') && !c.ok));
  const noCreds = await runPreflight({ evidencePath: ep, online: true, fetchImpl: pages, now, env: {} });
  assert.equal(noCreds.ok, false);
  const spend = async (url, init) => {
    if (!init?.headers?.['x-tc-action']) return pages(url);
    const a = init.headers['x-tc-action'];
    const R = a === 'DescribePlans' ? { Plans: [FREE] } : a === 'DescribeZones' ? { Zones: [ZONE] } : { Ready: 1, SummaryTotal: { RealTotalCost: '0.37' } };
    return new Response(JSON.stringify({ Response: R }));
  };
  const blocked = await runPreflight({ evidencePath: ep, online: true, fetchImpl: spend, now, env: { ZC_AUDITOR_SECRET_ID: 'IKIDx', ZC_AUDITOR_SECRET_KEY: 'k' } });
  assert.equal(blocked.ok, false);
  assert.match(blocked.checks.find((c) => c.name.startsWith('cost guard')).detail, /0\.37/);
});

test('emergency stop deletes only the named project in the configured zone', async () => {
  const { emergencyStop } = await import('../scripts/cost-guard.js');
  const calls = [];
  const fetchImpl = async (url, init) => {
    const a = init.headers['x-tc-action'];
    calls.push({ host: new URL(url).host, a, body: JSON.parse(init.body), version: init.headers['x-tc-version'], region: init.headers['x-tc-region'] });
    if (a === 'DescribeProjects') return new Response(JSON.stringify({ Response: { Projects: [{ ProjectId: 'p-1', Name: 'zero-cost-serverless-llm' }, { ProjectId: 'p-2', Name: 'something-else' }] } }));
    return new Response(JSON.stringify({ Response: {} }));
  };
  const ids = await emergencyStop({ env: { ZC_DEPLOYER_SECRET_ID: 'IKIDx', ZC_DEPLOYER_SECRET_KEY: 'k', ZC_MAKERS_ZONE_ID: 'zone-1' }, fetchImpl });
  assert.deepEqual(ids, ['p-1']);
  assert.deepEqual(calls.map((c) => c.a), ['DescribeProjects', 'DeleteProject']);
  assert.ok(calls.every((c) => c.region === 'ap-singapore'), 'Makers calls must target ap-singapore');
  assert.deepEqual(calls[1].body, { ZoneId: 'zone-1', ProjectId: 'p-1' });
  assert.ok(calls.every((c) => c.host === 'makers.tencentcloudapi.com' && c.version === '2026-11-13'));
});

test('emergency stop refuses without deployer credentials or zone', async () => {
  const { emergencyStop } = await import('../scripts/cost-guard.js');
  await assert.rejects(emergencyStop({ env: { ZC_DEPLOYER_SECRET_ID: 'x', ZC_DEPLOYER_SECRET_KEY: 'y' }, fetchImpl: async () => { throw new Error('no'); } }), /ZC_MAKERS_ZONE_ID/);
});
