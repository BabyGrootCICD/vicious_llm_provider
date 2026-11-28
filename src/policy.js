// Zero-cost policy validation and provider admission.
// Everything here is pure and deterministic: no I/O, no clock unless `now` is omitted.
// Default is DENY. A provider is admitted only when every check passes.

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export const EVIDENCE_MAX_AGE_MS = 7 * DAY;
export const SWITCH_PROPAGATION_MS = HOUR; // Alibaba says the switch needs time to take effect.
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
export const ALIBABA_REGION = 'ap-southeast-1'; // Only Singapore has free quota (official docs, 2026-11).
export const ALIBABA_KEY_MAX_MODELS = 30;

const ALLOWED_RESOURCES = new Set(['edge_functions', 'cloud_functions', 'sandbox', 'models', 'kv', 'blob']);
const KNOWN_PROVIDERS = new Set(['tencent', 'alibaba']);
const ROUTE_TARGETS = new Map([
  ['tencent.models', 'tencent'],
  ['alibaba.model_studio', 'alibaba'],
]);
const REQUIRED_ALIBABA_FORBIDDEN = [
  'gpu', 'ecs', 'function_compute', 'pai', 'oss', 'fine_tuning',
  'batch_inference', 'paid_subscription', 'provisioned_throughput', 'oauth_free_tier',
];
export const MAX_CARD_LIMIT_USD = 5;
const CAPPED_CARD_TYPES = new Set(['virtual', 'prepaid']);
const FORBIDDEN_FLAGS = ['paid_resources', 'paid_fallback', 'auto_upgrade', 'auto_renewal', 'unknown_billing'];

/** Static policy validation. Returns { ok, errors[] }. */
export function validatePolicy(p) {
  const errors = [];
  const err = (m) => errors.push(m);
  if (!p || typeof p !== 'object') return { ok: false, errors: ['policy must be an object'] };

  const b = p.billing ?? {};
  if (b.maximum_usd !== 0) err('billing.maximum_usd must be exactly 0');
  if (b.maximum_lifetime_usd !== 0) err('billing.maximum_lifetime_usd must be exactly 0');
  if (b.mode !== 'strict') err('billing.mode must be "strict"');
  if (b.default_action !== 'deny') err('billing.default_action must be "deny"');
  for (const f of FORBIDDEN_FLAGS) if (b[f] !== 'forbidden') err(`billing.${f} must be "forbidden"`);
  if (!(typeof b.budget_safety_ratio === 'number' && b.budget_safety_ratio > 0 && b.budget_safety_ratio <= 0.8)) {
    err('billing.budget_safety_ratio must be in (0, 0.8]');
  }
  const pc = b.payment_card ?? {};
  if (pc.allowed !== 'capped_only') err('billing.payment_card.allowed must be "capped_only"');
  if (!(typeof pc.max_limit_usd === 'number' && pc.max_limit_usd >= 0 && pc.max_limit_usd <= MAX_CARD_LIMIT_USD)) {
    err(`billing.payment_card.max_limit_usd must be in [0, ${MAX_CARD_LIMIT_USD}]`);
  }
  if (!Array.isArray(pc.allowed_types) || pc.allowed_types.length === 0 || !pc.allowed_types.every((x) => CAPPED_CARD_TYPES.has(x))) {
    err('billing.payment_card.allowed_types must be a non-empty subset of ["virtual","prepaid"]');
  }
  if (b.cost_guard?.required_when_card_bound !== true) err('billing.cost_guard.required_when_card_bound must be true');
  if (b.cost_guard?.max_month_spend_usd !== 0) err('billing.cost_guard.max_month_spend_usd must be exactly 0');

  const infra = p.infrastructure ?? {};
  if (infra.provider !== 'tencent') err('infrastructure.provider must be "tencent"');
  if (infra.platform !== 'edgeone-makers') err('infrastructure.platform must be "edgeone-makers"');
  if (infra.required_plan !== 'free') err('infrastructure.required_plan must be "free"');
  const res = infra.resources ?? {};
  for (const [k, v] of Object.entries(res)) {
    if (!ALLOWED_RESOURCES.has(k)) err(`unknown infrastructure resource: ${k}`);
    if (typeof v !== 'boolean') err(`infrastructure.resources.${k} must be boolean`);
  }
  if (res.sandbox === true) err('sandbox must stay disabled until the Sandbox PoC gate passes');

  const providers = p.providers ?? {};
  for (const name of Object.keys(providers)) if (!KNOWN_PROVIDERS.has(name)) err(`unknown provider: ${name}`);
  const t = providers.tencent;
  if (!t) err('providers.tencent is required');
  else {
    if (t.role !== 'primary') err('providers.tencent.role must be "primary"');
    if (typeof t.enabled !== 'boolean') err('providers.tencent.enabled must be boolean');
    if (t.hard_quota_required !== true) err('providers.tencent.hard_quota_required must be true');
    if (!(Number.isInteger(t.quota?.tokens) && t.quota.tokens > 0)) err('providers.tencent.quota.tokens must be a positive integer');
    if (typeof t.quota?.renews !== 'boolean') err('providers.tencent.quota.renews must be boolean');
    if (!Array.isArray(t.allowed_models)) err('providers.tencent.allowed_models must be an array');
  }
  const a = providers.alibaba;
  if (a) {
    if (a.role !== 'fallback') err('providers.alibaba.role must be "fallback"');
    if (typeof a.enabled !== 'boolean') err('providers.alibaba.enabled must be boolean');
    if (a.auto_enable !== false) err('providers.alibaba.auto_enable must be false');
    if (a.region !== ALIBABA_REGION) err(`providers.alibaba.region must be "${ALIBABA_REGION}"`);
    if (a.service !== 'model-studio') err('providers.alibaba.service must be "model-studio"');
    if (a.inference_only !== true) err('providers.alibaba.inference_only must be true');
    for (const [k, v] of Object.entries(a.requirements ?? {})) if (v !== true) err(`providers.alibaba.requirements.${k} must be true`);
    for (const k of ['free_quota_only', 'effective_status_verified', 'valid_quota', 'restricted_api_key', 'exact_model_allowlist', 'quota_expiration_check']) {
      if (a.requirements?.[k] !== true) err(`providers.alibaba.requirements.${k} is required`);
    }
    if (!Array.isArray(a.allowed_models)) err('providers.alibaba.allowed_models must be an array');
    else if (a.allowed_models.length > ALIBABA_KEY_MAX_MODELS) err(`providers.alibaba.allowed_models exceeds ${ALIBABA_KEY_MAX_MODELS}`);
    const forb = new Set(a.forbidden ?? []);
    for (const f of REQUIRED_ALIBABA_FORBIDDEN) if (!forb.has(f)) err(`providers.alibaba.forbidden must include "${f}"`);
  }

  const r = p.routing ?? {};
  if (r.strategy !== 'primary_then_fallback') err('routing.strategy must be "primary_then_fallback"');
  if (!Array.isArray(r.order) || r.order.length === 0) err('routing.order must be a non-empty array');
  else {
    for (const o of r.order) if (!ROUTE_TARGETS.has(o)) err(`routing.order contains unsupported target: ${o}`);
    if (r.order[0] !== 'tencent.models') err('routing.order must start with tencent.models (Tencent is primary)');
  }
  for (const f of ['fallback_on_refusal', 'fallback_on_unknown_billing', 'fallback_after_partial_stream']) {
    if (r[f] !== false) err(`routing.${f} must be false`);
  }
  if (r.require_capability_match !== true) err('routing.require_capability_match must be true');
  if (!(Number.isInteger(r.max_retries) && r.max_retries >= 0 && r.max_retries <= 1)) err('routing.max_retries must be 0 or 1');
  if (r.exhaustion?.action !== 'reject' || r.exhaustion?.http_status !== 503 || r.exhaustion?.error !== 'ZERO_COST_CAPACITY_EXHAUSTED') {
    err('routing.exhaustion must reject with 503 ZERO_COST_CAPACITY_EXHAUSTED');
  }

  const l = p.limits ?? {};
  for (const k of ['max_body_bytes', 'max_messages', 'max_output_tokens', 'requests_per_minute_per_token']) {
    if (!(Number.isInteger(l[k]) && l[k] > 0)) err(`limits.${k} must be a positive integer`);
  }
  if (l.default_thinking !== undefined && !['enabled', 'disabled'].includes(l.default_thinking)) err('limits.default_thinking must be enabled or disabled');
  if (l.max_body_bytes > 6_000_000) err('limits.max_body_bytes exceeds the Cloud Functions 6 MB body limit');

  return { ok: errors.length === 0, errors };
}

/** Map routing.order entries to provider names. */
export function routeProviders(policy) {
  return (policy?.routing?.order ?? []).map((o) => ROUTE_TARGETS.get(o)).filter(Boolean);
}

function parseTime(v) {
  if (typeof v !== 'string') return NaN;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : NaN;
}

/** Evidence timestamp must exist, not be in the future, and be at most EVIDENCE_MAX_AGE_MS old. */
export function isFresh(ts, now, maxAge = EVIDENCE_MAX_AGE_MS) {
  const t = parseTime(ts);
  if (!Number.isFinite(t)) return false;
  if (t > now + CLOCK_SKEW_MS) return false;
  return now - t <= maxAge;
}

/**
 * A bound card is tolerated only when it is a capped virtual/prepaid card within policy,
 * because Tencent refuses all write APIs until a card is added. The card limit is then the
 * hard worst-case ceiling; the cost guard (scripts/cost-guard.js) keeps actual spend at 0.
 */
export function checkPaymentCard(t, policy, now) {
  if (t.payment_method_bound === false) return null;
  if (t.payment_method_bound !== true) return 'tencent_payment_method_bound';
  const rule = policy?.billing?.payment_card;
  const c = t.payment_card;
  if (!rule || rule.allowed !== 'capped_only') return 'tencent_payment_method_bound';
  if (!c || typeof c !== 'object') return 'payment_card_undocumented';
  if (!rule.allowed_types?.includes(c.type)) return 'payment_card_not_capped_type';
  if (!(typeof c.spend_limit_usd === 'number' && c.spend_limit_usd >= 0 && c.spend_limit_usd <= rule.max_limit_usd)) {
    return 'payment_card_limit_too_high';
  }
  if (c.auto_top_up !== false) return 'payment_card_auto_top_up';
  if (!isFresh(c.verified_at, now)) return 'payment_card_evidence_stale';
  // Billing Center -> Account Info -> "Auto Payment" makes Tencent pull money from the card on its own.
  if (t.auto_payment !== false) return 'tencent_auto_payment_enabled';
  return null;
}

export function checkTencentEvidence(t, now, policy) {
  if (!t || typeof t !== 'object') return 'no_tencent_evidence';
  if (t.plan !== 'free') return 'tencent_plan_not_free';
  const card = checkPaymentCard(t, policy, now);
  if (card) return card;
  if (t.auto_renew !== false) return 'tencent_auto_renew_not_disabled';
  if (!isFresh(t.verified_at, now)) return 'tencent_evidence_stale';
  if (!isFresh(t.pricing_verified_at, now)) return 'tencent_pricing_unverified';
  if (typeof t.operator !== 'string' || !t.operator || t.operator === 'REPLACE_ME') return 'tencent_evidence_no_operator';
  return null;
}

export function checkAlibabaAccount(a, now) {
  if (!a || typeof a !== 'object') return 'no_alibaba_evidence';
  if (a.dedicated_account !== true) return 'alibaba_account_not_dedicated';
  if (a.arrears !== false) return 'alibaba_account_arrears_unknown';
  if (a.region !== ALIBABA_REGION) return 'alibaba_wrong_region';
  if (!isFresh(a.verified_at, now)) return 'alibaba_evidence_stale';
  if (typeof a.operator !== 'string' || !a.operator || a.operator === 'REPLACE_ME') return 'alibaba_evidence_no_operator';
  if (!Array.isArray(a.models)) return 'alibaba_models_missing';
  return null;
}

export function checkAlibabaModelEvidence(m, account, now) {
  if (!m) return 'no_model_evidence';
  if (m.region !== ALIBABA_REGION) return 'model_wrong_region';
  if (m.free_quota_only !== true) return 'free_quota_only_not_enabled';
  const enabledAt = parseTime(m.free_quota_only_enabled_at);
  if (!Number.isFinite(enabledAt) || now - enabledAt < SWITCH_PROPAGATION_MS) return 'free_quota_only_not_propagated';
  if (!isFresh(m.verified_at, now)) return 'model_evidence_stale';
  const exp = parseTime(m.expires_at);
  if (!Number.isFinite(exp) || exp <= now) return 'free_quota_expired';
  if (!(Number.isInteger(m.free_tokens) && m.free_tokens > 0)) return 'free_tokens_invalid';
  if (m.key_scope !== 'custom') return 'api_key_not_custom_scoped';
  if (!Array.isArray(m.key_models) || !m.key_models.includes(m.model)) return 'api_key_scope_excludes_model';
  if (m.key_models.length > ALIBABA_KEY_MAX_MODELS) return 'api_key_scope_too_wide';
  // The key must not be able to call any model that lacks its own free-only evidence.
  const evidenced = new Set(account.models.filter((x) => x.free_quota_only === true).map((x) => x.model));
  if (!m.key_models.every((k) => evidenced.has(k))) return 'api_key_scope_includes_unverified_model';
  if (typeof m.screenshot_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(m.screenshot_sha256) || /^0+$/.test(m.screenshot_sha256)) {
    return 'missing_screenshot_hash';
  }
  return null;
}

/**
 * Runtime admission for one provider/model pair.
 * @returns {{admitted: boolean, reason: string}}
 */
export function admitProvider({ provider, model, policy, evidence, env = {}, now = Date.now() }) {
  const deny = (reason) => ({ admitted: false, reason });
  const pv = validatePolicy(policy);
  if (!pv.ok) return deny('policy_invalid');
  const cfg = policy.providers?.[provider];
  if (!cfg) return deny('unknown_provider');
  if (cfg.enabled !== true) return deny('provider_disabled');
  if (!Array.isArray(cfg.allowed_models) || !cfg.allowed_models.includes(model)) return deny('model_not_allowlisted');

  if (provider === 'tencent') {
    if (env.TENCENT_LIVE !== '1') return deny('live_flag_off');
    const r = checkTencentEvidence(evidence?.tencent, now, policy);
    return r ? deny(r) : { admitted: true, reason: 'ok' };
  }
  if (provider === 'alibaba') {
    if (env.ALIBABA_LIVE !== '1') return deny('live_flag_off');
    const acct = evidence?.alibaba;
    const r1 = checkAlibabaAccount(acct, now);
    if (r1) return deny(r1);
    const m = acct.models.find((x) => x.model === model);
    const r2 = checkAlibabaModelEvidence(m, acct, now);
    return r2 ? deny(r2) : { admitted: true, reason: 'ok' };
  }
  return deny('unknown_provider');
}

/** Parse evidence JSON from an env var. Returns null (deny) on any problem. */
export function parseEvidence(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const e = JSON.parse(raw);
    if (!e || e.schema_version !== 1) return null;
    return e;
  } catch {
    return null;
  }
}
