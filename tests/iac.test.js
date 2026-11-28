import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { buildArtifact, RUNTIME_PATHS } from '../scripts/build-makers.js';
import { resolveEvidence } from '../src/runtime.js';
import repoEvidence from '../src/evidence.generated.js';
import { validEvidence } from './helpers.js';

test('repo copy of evidence.generated.js is null (no evidence committed)', () => {
  assert.equal(repoEvidence, null);
});

test('resolveEvidence: env override, then bundled, else null', () => {
  const ev = validEvidence();
  assert.equal(resolveEvidence({}, null), null);
  assert.equal(resolveEvidence({}, { schema_version: 2 }), null);
  assert.deepEqual(resolveEvidence({}, ev), ev);
  const other = { ...ev, tencent: { ...ev.tencent, operator: 'env' } };
  assert.equal(resolveEvidence({ PROVIDER_EVIDENCE_JSON: JSON.stringify(other) }, ev).tencent.operator, 'env');
  assert.equal(resolveEvidence({ PROVIDER_EVIDENCE_JSON: '{broken' }, ev).tencent.operator, 'tester');
});

test('artifact: runtime files only, evidence bundled, single pinned dependency', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zc-art-'));
  const ep = path.join(dir, 'evidence.json');
  await writeFile(ep, JSON.stringify(validEvidence()));
  const out = path.join(dir, 'makers');
  const r = await buildArtifact({ out, evidencePath: ep });
  assert.equal(r.evidenceBundled, true);
  for (const p of RUNTIME_PATHS) assert.ok(existsSync(path.join(out, p)), p);
  for (const p of ['tests', 'docs', 'infra', 'scripts', '.ignore', 'config/provider-evidence.example.json']) {
    assert.ok(!existsSync(path.join(out, p)), `${p} must not be uploaded`);
  }
  const gen = await import(path.join(out, 'src/evidence.generated.js'));
  assert.equal(gen.default.tencent.operator, 'tester');
  const pkg = JSON.parse(await readFile(path.join(out, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies), ['@edgeone/pages-blob']);
  assert.match(pkg.dependencies['@edgeone/pages-blob'], /^\d+\.\d+\.\d+$/, 'exact pin');
  assert.ok((await readdir(path.join(out, 'cloud-functions/v1'))).includes('models.js'));
});

test('artifact without evidence bundles null (all providers denied)', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zc-art-'));
  const r = await buildArtifact({ out: path.join(dir, 'm'), evidencePath: path.join(dir, 'missing.json') });
  assert.equal(r.evidenceBundled, false);
  const gen = await import(path.join(dir, 'm/src/evidence.generated.js'));
  assert.equal(gen.default, null);
});

test('preflight --terraform speaks the external data source protocol and exits 0 even on failure', () => {
  const r = spawnSync(process.execPath, ['scripts/preflight.js', '--terraform', '--evidence', '/nonexistent.json'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, 'false');
  assert.equal(typeof out.failed, 'string');
  for (const v of Object.values(out)) assert.equal(typeof v, 'string');
});

test('terraform config never manages zones, plans or paid resources', async () => {
  const dir = 'infra/terraform/tencent';
  const tf = (await Promise.all((await readdir(dir)).filter((f) => f.endsWith('.tf')).map((f) => readFile(path.join(dir, f), 'utf8')))).join('\n').replace(/^\s*#.*$/gm, '');
  const resources = [...tf.matchAll(/^resource\s+"([^"]+)"/gm)].map((m) => m[1]).sort();
  assert.deepEqual(resources, ['tencentcloud_makers_project', 'tencentcloud_makers_project_envs', 'terraform_data']);
  assert.doesNotMatch(tf, /tencentcloud_teo_zone|tencentcloud_cos|tencentcloud_instance|_plan"/);
  assert.doesNotMatch(tf, /action_trigger/, 'deployments must only run when invoked explicitly');
});

test('iac.sh gates every mutating command', async () => {
  const sh = await readFile('scripts/iac.sh', 'utf8');
  for (const cmd of ['plan)', 'apply)']) assert.match(sh, new RegExp(`\\n  ${cmd.replace(')', '\\)')} gate;`));
  assert.match(sh, /deploy\(\) \{\n  local env="\$1"\n  gate\n/);
  assert.match(sh, /CONFIRM_ZERO_COST/);
});

test('guardrails: only CAM + budget, users are API-only, deny covers every plan purchase API', async () => {
  const dir = 'infra/terraform/tencent-guardrails';
  const tf = (await Promise.all((await readdir(dir)).filter((f) => f.endsWith('.tf')).map((f) => readFile(path.join(dir, f), 'utf8')))).join('\n').replace(/^\s*#.*$/gm, '');
  const resources = [...new Set([...tf.matchAll(/^resource\s+"([^"]+)"/gm)].map((m) => m[1]))].sort();
  assert.deepEqual(resources, ['tencentcloud_billing_budget', 'tencentcloud_cam_policy', 'tencentcloud_cam_user', 'tencentcloud_cam_user_policy_attachment']);
  assert.match(tf, /console_login\s*=\s*false/);
  for (const a of ['teo:CreatePlan', 'teo:CreatePlanForZone', 'teo:UpgradePlan', 'teo:RenewPlan', 'teo:IncreasePlanQuota', 'teo:ModifyPlan', 'teo:BindZoneToPlan', 'teo:CreateZone', 'cvm:*', 'cam:*']) {
    assert.ok(tf.includes(`"${a}"`), `deny list must include ${a}`);
  }
  assert.match(tf, /effect = "deny"/);
  // Deployer must not be able to do anything outside Makers project/deploy + reads.
  const allow = tf.slice(tf.indexOf('deployer_actions'), tf.indexOf('auditor_actions'));
  for (const a of allow.match(/"[a-z]+:[A-Za-z*]+"/g)) assert.match(a, /^"(makers:|teo:Describe)/, a);
});

test('makers stack is never run with the root key', async () => {
  const sh = await readFile('scripts/iac.sh', 'utf8');
  assert.match(sh, /use_creds deployer/);
  assert.doesNotMatch(sh.slice(sh.indexOf('cmd=')), /use_creds root[^\n]*\n[^\n]*(deploy|apply_makers)/);
});
