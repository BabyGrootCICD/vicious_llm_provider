import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validatePolicy, admitProvider, parseEvidence, isFresh } from '../src/policy.js';
import { basePolicy, livePolicy, validEvidence, NOW } from './helpers.js';

const env = { TENCENT_LIVE: '1', ALIBABA_LIVE: '1' };

test('shipped config still serves nothing without the live flag and fresh evidence', () => {
  const base = { provider: 'tencent', model: '@makers/deepseek-v4-flash', policy: basePolicy(), now: NOW };
  assert.equal(admitProvider({ ...base, evidence: validEvidence(), env: { TENCENT_LIVE: '0' } }).admitted, false);
  assert.equal(admitProvider({ ...base, evidence: null, env }).admitted, false);
  assert.equal(admitProvider({ ...base, model: '@makers/other', evidence: validEvidence(), env }).admitted, false);
});
const admit = (provider, model, over = {}) =>
  admitProvider({ provider, model, policy: livePolicy(), evidence: validEvidence(), env, now: NOW, ...over });

test('shipped policy is valid: tencent allowlists exactly deepseek-v4-flash, alibaba disabled', () => {
  const p = basePolicy();
  assert.deepEqual(validatePolicy(p), { ok: true, errors: [] });
  assert.equal(p.providers.tencent.enabled, true);
  assert.deepEqual(p.providers.tencent.allowed_models, ['@makers/deepseek-v4-flash']);
  assert.equal(p.providers.alibaba.enabled, false);
  assert.deepEqual(p.providers.alibaba.allowed_models, []);
});

for (const [name, mutate] of [
  ['budget above zero', (p) => { p.billing.maximum_usd = 1; }],
  ['lifetime budget above zero', (p) => { p.billing.maximum_lifetime_usd = 0.01; }],
  ['default allow', (p) => { p.billing.default_action = 'allow'; }],
  ['paid fallback allowed', (p) => { p.billing.paid_fallback = 'allowed'; }],
  ['auto upgrade allowed', (p) => { p.billing.auto_upgrade = 'allowed'; }],
  ['unknown billing allowed', (p) => { p.billing.unknown_billing = 'allowed'; }],
  ['safety ratio above 0.8', (p) => { p.billing.budget_safety_ratio = 0.95; }],
  ['Pro plan', (p) => { p.infrastructure.required_plan = 'pro'; }],
  ['unknown resource (gpu)', (p) => { p.infrastructure.resources.gpu = true; }],
  ['sandbox enabled', (p) => { p.infrastructure.resources.sandbox = true; }],
  ['unknown provider', (p) => { p.providers.openai = { role: 'fallback' }; }],
  ['alibaba auto-enable', (p) => { p.providers.alibaba.auto_enable = true; }],
  ['alibaba outside Singapore', (p) => { p.providers.alibaba.region = 'cn-beijing'; }],
  ['alibaba forbidden list weakened', (p) => { p.providers.alibaba.forbidden = ['gpu']; }],
  ['alibaba requirement relaxed', (p) => { p.providers.alibaba.requirements.free_quota_only = false; }],
  ['fallback on refusal', (p) => { p.routing.fallback_on_refusal = true; }],
  ['fallback on unknown billing', (p) => { p.routing.fallback_on_unknown_billing = true; }],
  ['retry after partial stream', (p) => { p.routing.fallback_after_partial_stream = true; }],
  ['alibaba as primary', (p) => { p.routing.order = ['alibaba.model_studio', 'tencent.models']; }],
  ['sandbox in routing', (p) => { p.routing.order = ['tencent.models', 'tencent.sandbox']; }],
  ['exhaustion not 503', (p) => { p.routing.exhaustion.http_status = 200; }],
  ['too many retries', (p) => { p.routing.max_retries = 5; }],
  ['body limit above Cloud Functions limit', (p) => { p.limits.max_body_bytes = 10_000_000; }],
]) {
  test(`policy rejects: ${name}`, () => {
    const p = basePolicy();
    mutate(p);
    assert.equal(validatePolicy(p).ok, false);
  });
}

test('admission: shipped (disabled) policy denies every provider', () => {
  for (const provider of ['tencent', 'alibaba']) {
    const r = admitProvider({ provider, model: 'x', policy: basePolicy(), evidence: validEvidence(), env, now: NOW });
    assert.equal(r.admitted, false);
  }
});

test('admission: valid evidence admits both providers', () => {
  assert.deepEqual(admit('tencent', '@makers/test-model'), { admitted: true, reason: 'ok' });
  assert.deepEqual(admit('alibaba', 'qwen-test'), { admitted: true, reason: 'ok' });
});

test('admission: manually enabling a provider without evidence is denied', () => {
  assert.equal(admit('alibaba', 'qwen-test', { evidence: null }).reason, 'no_alibaba_evidence');
  assert.equal(admit('tencent', '@makers/test-model', { evidence: null }).reason, 'no_tencent_evidence');
});

test('admission: live flag must be set', () => {
  assert.equal(admit('tencent', '@makers/test-model', { env: {} }).reason, 'live_flag_off');
  assert.equal(admit('alibaba', 'qwen-test', { env: { TENCENT_LIVE: '1' } }).reason, 'live_flag_off');
});

test('admission: model must be allowlisted', () => {
  assert.equal(admit('alibaba', 'qwen-max').reason, 'model_not_allowlisted');
});

test('admission: invalid policy denies everything', () => {
  const p = livePolicy();
  p.billing.maximum_usd = 10;
  assert.equal(admit('tencent', '@makers/test-model', { policy: p }).reason, 'policy_invalid');
});

const CARD = { type: 'virtual', spend_limit_usd: 2, auto_top_up: false, verified_at: new Date(NOW - 3600e3).toISOString() };

test('tencent evidence: capped virtual card within policy is admitted', () => {
  const e = validEvidence();
  e.tencent.payment_method_bound = true;
  e.tencent.payment_card = CARD;
  e.tencent.auto_payment = false;
  assert.deepEqual(admit('tencent', '@makers/test-model', { evidence: e }), { admitted: true, reason: 'ok' });
});

for (const [name, mutate] of [
  ['card rule not capped_only', (p) => { p.billing.payment_card.allowed = 'any'; }],
  ['card limit above hard maximum', (p) => { p.billing.payment_card.max_limit_usd = 100; }],
  ['credit cards allowed', (p) => { p.billing.payment_card.allowed_types = ['virtual', 'credit']; }],
  ['cost guard optional', (p) => { p.billing.cost_guard.required_when_card_bound = false; }],
  ['monthly spend tolerance', (p) => { p.billing.cost_guard.max_month_spend_usd = 1; }],
]) {
  test(`policy rejects: ${name}`, () => {
    const p = basePolicy();
    mutate(p);
    assert.equal(validatePolicy(p).ok, false);
  });
}

const tencentCases = [
  ['paid plan', (e) => { e.tencent.plan = 'pro'; }, 'tencent_plan_not_free'],
  ['card bound, cap undocumented', (e) => { e.tencent.payment_method_bound = true; }, 'payment_card_undocumented'],
  ['card bound, ordinary credit card', (e) => { e.tencent.payment_method_bound = true; e.tencent.payment_card = { ...CARD, type: 'credit' }; }, 'payment_card_not_capped_type'],
  ['card bound, limit above policy', (e) => { e.tencent.payment_method_bound = true; e.tencent.payment_card = { ...CARD, spend_limit_usd: 50 }; }, 'payment_card_limit_too_high'],
  ['card bound, limit unknown', (e) => { e.tencent.payment_method_bound = true; e.tencent.payment_card = { ...CARD, spend_limit_usd: undefined }; }, 'payment_card_limit_too_high'],
  ['card bound, Billing Center auto payment on', (e) => { e.tencent.payment_method_bound = true; e.tencent.payment_card = CARD; e.tencent.auto_payment = true; }, 'tencent_auto_payment_enabled'],
  ['card bound, auto payment undocumented', (e) => { e.tencent.payment_method_bound = true; e.tencent.payment_card = CARD; delete e.tencent.auto_payment; }, 'tencent_auto_payment_enabled'],
  ['card bound, auto top-up on', (e) => { e.tencent.payment_method_bound = true; e.tencent.payment_card = { ...CARD, auto_top_up: true }; }, 'payment_card_auto_top_up'],
  ['card bound, stale card evidence', (e) => { e.tencent.payment_method_bound = true; e.tencent.payment_card = { ...CARD, verified_at: new Date(NOW - 30 * 86400e3).toISOString() }; }, 'payment_card_evidence_stale'],
  ['payment method unknown', (e) => { delete e.tencent.payment_method_bound; }, 'tencent_payment_method_bound'],
  ['auto renew', (e) => { e.tencent.auto_renew = true; }, 'tencent_auto_renew_not_disabled'],
  ['stale attestation', (e) => { e.tencent.verified_at = new Date(NOW - 8 * 86400e3).toISOString(); }, 'tencent_evidence_stale'],
  ['future attestation', (e) => { e.tencent.verified_at = new Date(NOW + 86400e3).toISOString(); }, 'tencent_evidence_stale'],
  ['pricing unverified', (e) => { delete e.tencent.pricing_verified_at; }, 'tencent_pricing_unverified'],
  ['placeholder operator', (e) => { e.tencent.operator = 'REPLACE_ME'; }, 'tencent_evidence_no_operator'],
];
for (const [name, mutate, reason] of tencentCases) {
  test(`tencent evidence denied: ${name}`, () => {
    const e = validEvidence();
    mutate(e);
    assert.equal(admit('tencent', '@makers/test-model', { evidence: e }).reason, reason);
  });
}

const alibabaCases = [
  ['arrears unknown', (e) => { delete e.alibaba.arrears; }, 'alibaba_account_arrears_unknown'],
  ['account in arrears', (e) => { e.alibaba.arrears = true; }, 'alibaba_account_arrears_unknown'],
  ['shared account', (e) => { e.alibaba.dedicated_account = false; }, 'alibaba_account_not_dedicated'],
  ['account wrong region', (e) => { e.alibaba.region = 'cn-beijing'; }, 'alibaba_wrong_region'],
  ['no model evidence', (e) => { e.alibaba.models = []; }, 'no_model_evidence'],
  ['model wrong region', (e) => { e.alibaba.models[0].region = 'us-east-1'; }, 'model_wrong_region'],
  ['free quota only off', (e) => { e.alibaba.models[0].free_quota_only = false; }, 'free_quota_only_not_enabled'],
  ['switch not propagated (<1h)', (e) => { e.alibaba.models[0].free_quota_only_enabled_at = new Date(NOW - 10 * 60e3).toISOString(); }, 'free_quota_only_not_propagated'],
  ['stale model evidence', (e) => { e.alibaba.models[0].verified_at = new Date(NOW - 9 * 86400e3).toISOString(); }, 'model_evidence_stale'],
  ['free quota expired', (e) => { e.alibaba.models[0].expires_at = new Date(NOW - 1).toISOString(); }, 'free_quota_expired'],
  ['expiry missing', (e) => { delete e.alibaba.models[0].expires_at; }, 'free_quota_expired'],
  ['free tokens unknown', (e) => { delete e.alibaba.models[0].free_tokens; }, 'free_tokens_invalid'],
  ['all-models key', (e) => { e.alibaba.models[0].key_scope = 'all'; }, 'api_key_not_custom_scoped'],
  ['key scope excludes model', (e) => { e.alibaba.models[0].key_models = ['other']; }, 'api_key_scope_excludes_model'],
  ['key can call an unverified model', (e) => { e.alibaba.models[0].key_models = ['qwen-test', 'qwen-max']; }, 'api_key_scope_includes_unverified_model'],
  ['no screenshot hash', (e) => { e.alibaba.models[0].screenshot_sha256 = '0'.repeat(64); }, 'missing_screenshot_hash'],
];
for (const [name, mutate, reason] of alibabaCases) {
  test(`alibaba evidence denied: ${name}`, () => {
    const e = validEvidence();
    mutate(e);
    assert.equal(admit('alibaba', 'qwen-test', { evidence: e }).reason, reason);
  });
}

test('parseEvidence fails closed on garbage', () => {
  assert.equal(parseEvidence(undefined), null);
  assert.equal(parseEvidence(''), null);
  assert.equal(parseEvidence('{nope'), null);
  assert.equal(parseEvidence('{"schema_version":2}'), null);
  assert.equal(parseEvidence(JSON.stringify(validEvidence())).schema_version, 1);
});

test('isFresh rejects invalid dates', () => {
  assert.equal(isFresh('not-a-date', NOW), false);
  assert.equal(isFresh(undefined, NOW), false);
});
