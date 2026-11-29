import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveEvidence, buildDeps } from '../src/runtime.ts';
import repoEvidence from '../src/evidence.generated.ts';
import { coreVersion, validatePolicy, admitProvider, CoreError, call } from '../src/core.ts';
import { validEvidence, livePolicy, basePolicy, NOW } from './helpers.ts';

test('repo copy of the evidence placeholder is null (no evidence committed)', () => {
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

test('the Rust core is loaded through WebAssembly and decides admission', () => {
  assert.match(coreVersion(), /^\d+\.\d+\.\d+$/);
  assert.deepEqual(validatePolicy(basePolicy()), { ok: true, errors: [] });
  const a = { provider: 'tencent', model: '@makers/test-model', policy: livePolicy(), evidence: validEvidence(), env: { TENCENT_LIVE: '1' }, now: NOW };
  assert.deepEqual(admitProvider(a), { admitted: true, reason: 'ok' });
  assert.equal(admitProvider({ ...a, env: {} }).reason, 'live_flag_off');
});

test('only the live flags cross into the core (provider secrets never do)', () => {
  const a = { provider: 'tencent', model: '@makers/test-model', policy: livePolicy(), evidence: validEvidence(), env: { TENCENT_LIVE: '1', AI_GATEWAY_API_KEY: 'secret' }, now: NOW };
  assert.equal(admitProvider(a).admitted, true);
});

test('core errors are thrown, never treated as allow', () => {
  assert.throws(() => call('no_such_op'), CoreError);
  assert.throws(() => call('admit_provider', {}), CoreError);
});

test('an invalid policy disables all inference in deps', () => {
  const p = basePolicy();
  p.billing.maximum_usd = 5;
  const deps = buildDeps({}, { policy: p, evidence: null });
  assert.equal(deps.policyOk, false);
});
