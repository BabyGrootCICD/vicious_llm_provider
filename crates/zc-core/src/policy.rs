//! Zero-cost policy validation and provider admission (port of `src/policy.js`).
//! Default is DENY: a provider is admitted only when every check passes.

use crate::json::{
    arr, arr_has_str, at, eq_str, int, is_bool, is_false, is_hex, is_true, num, num_eq, str_of,
    truthy,
};
use crate::time::{DAY, HOUR, MINUTE, parse_ms};
use serde_json::{Value, json};

pub const EVIDENCE_MAX_AGE_MS: i64 = 7 * DAY;
/// Alibaba says the Free-quota-only switch needs time to take effect.
pub const SWITCH_PROPAGATION_MS: i64 = HOUR;
pub const CLOCK_SKEW_MS: i64 = 5 * MINUTE;
/// Only Singapore has free quota (official docs, 2026-11).
pub const ALIBABA_REGION: &str = "ap-southeast-1";
pub const ALIBABA_KEY_MAX_MODELS: usize = 30;
pub const MAX_CARD_LIMIT_USD: f64 = 5.0;
/// Cloud Studio free high-performance (T4 GPU) workspace time per month. Official:
/// https://cloud.tencent.com/document/api/1039/80553 ("1万分钟高性能空间使用时长，超出后按量计费",
/// read 2026-12-08). The policy may lower it, never raise it.
pub const STUDIO_OFFICIAL_FREE_MINUTES: i64 = 10_000;
pub const STUDIO_SOURCE: &str = "https://cloud.tencent.com/document/api/1039/80553";
/// Idle auto-stop bounds for the workspace watchdog (studio/watchdog.py).
pub const STUDIO_IDLE_MINUTES_MAX: i64 = 30;
/// Modal Starter plan: free compute credit per UTC calendar month (`modal billing summary`,
/// https://modal.com/pricing, read 2026-12-10). The policy may lower it, never raise it.
pub const MODAL_STARTER_CREDIT_USD: f64 = 30.0;
pub const MODAL_SOURCE: &str = "https://modal.com/pricing";
/// Scale-to-zero bounds for the Modal GPU container (`scaledown_window`, modal_llm/app.py).
pub const MODAL_IDLE_SECONDS_MIN: i64 = 60;
pub const MODAL_IDLE_SECONDS_MAX: i64 = 900;

const ALLOWED_RESOURCES: [&str; 6] = [
    "edge_functions",
    "cloud_functions",
    "sandbox",
    "models",
    "kv",
    "blob",
];
const KNOWN_PROVIDERS: [&str; 4] = ["tencent", "studio", "modal", "alibaba"];
const ROUTE_TARGETS: [(&str, &str); 4] = [
    ("tencent.studio", "studio"),
    ("modal.serverless", "modal"),
    ("tencent.models", "tencent"),
    ("alibaba.model_studio", "alibaba"),
];
const REQUIRED_ALIBABA_FORBIDDEN: [&str; 10] = [
    "gpu",
    "ecs",
    "function_compute",
    "pai",
    "oss",
    "fine_tuning",
    "batch_inference",
    "paid_subscription",
    "provisioned_throughput",
    "oauth_free_tier",
];
const CAPPED_CARD_TYPES: [&str; 2] = ["virtual", "prepaid"];
const FORBIDDEN_FLAGS: [&str; 5] = [
    "paid_resources",
    "paid_fallback",
    "auto_upgrade",
    "auto_renewal",
    "unknown_billing",
];
const ALIBABA_REQUIRED: [&str; 6] = [
    "free_quota_only",
    "effective_status_verified",
    "valid_quota",
    "restricted_api_key",
    "exact_model_allowlist",
    "quota_expiration_check",
];
const LIMIT_KEYS: [&str; 4] = [
    "max_body_bytes",
    "max_messages",
    "max_output_tokens",
    "requests_per_minute_per_token",
];

#[derive(Debug, Clone, PartialEq)]
pub struct PolicyCheck {
    pub ok: bool,
    pub errors: Vec<String>,
}

/// Static policy validation.
pub fn validate_policy(p: &Value) -> PolicyCheck {
    let mut errors: Vec<String> = Vec::new();
    let mut err = |m: String| errors.push(m);
    if !p.is_object() {
        return PolicyCheck {
            ok: false,
            errors: vec!["policy must be an object".into()],
        };
    }

    let b = |k: &[&str]| at(p, &[&["billing"], k].concat()).cloned();
    if !num_eq(b(&["maximum_usd"]).as_ref(), 0.0) {
        err("billing.maximum_usd must be exactly 0".into());
    }
    if !num_eq(b(&["maximum_lifetime_usd"]).as_ref(), 0.0) {
        err("billing.maximum_lifetime_usd must be exactly 0".into());
    }
    if !eq_str(b(&["mode"]).as_ref(), "strict") {
        err("billing.mode must be \"strict\"".into());
    }
    if !eq_str(b(&["default_action"]).as_ref(), "deny") {
        err("billing.default_action must be \"deny\"".into());
    }
    for f in FORBIDDEN_FLAGS {
        if !eq_str(b(&[f]).as_ref(), "forbidden") {
            err(format!("billing.{f} must be \"forbidden\""));
        }
    }
    if !num(b(&["budget_safety_ratio"]).as_ref()).is_some_and(|r| r > 0.0 && r <= 0.8) {
        err("billing.budget_safety_ratio must be in (0, 0.8]".into());
    }
    if !eq_str(b(&["payment_card", "allowed"]).as_ref(), "capped_only") {
        err("billing.payment_card.allowed must be \"capped_only\"".into());
    }
    if !num(b(&["payment_card", "max_limit_usd"]).as_ref())
        .is_some_and(|x| (0.0..=MAX_CARD_LIMIT_USD).contains(&x))
    {
        err("billing.payment_card.max_limit_usd must be in [0, 5]".into());
    }
    let types_ok = arr(b(&["payment_card", "allowed_types"]).as_ref()).is_some_and(|a| {
        !a.is_empty()
            && a.iter()
                .all(|x| x.as_str().is_some_and(|s| CAPPED_CARD_TYPES.contains(&s)))
    });
    if !types_ok {
        err("billing.payment_card.allowed_types must be a non-empty subset of [\"virtual\",\"prepaid\"]".into());
    }
    if !is_true(b(&["cost_guard", "required_when_card_bound"]).as_ref()) {
        err("billing.cost_guard.required_when_card_bound must be true".into());
    }
    if !num_eq(b(&["cost_guard", "max_month_spend_usd"]).as_ref(), 0.0) {
        err("billing.cost_guard.max_month_spend_usd must be exactly 0".into());
    }

    if !eq_str(at(p, &["infrastructure", "provider"]), "tencent") {
        err("infrastructure.provider must be \"tencent\"".into());
    }
    if !eq_str(at(p, &["infrastructure", "platform"]), "edgeone-makers") {
        err("infrastructure.platform must be \"edgeone-makers\"".into());
    }
    if !eq_str(at(p, &["infrastructure", "required_plan"]), "free") {
        err("infrastructure.required_plan must be \"free\"".into());
    }
    if let Some(res) = at(p, &["infrastructure", "resources"]).and_then(Value::as_object) {
        for (k, v) in res {
            if !ALLOWED_RESOURCES.contains(&k.as_str()) {
                err(format!("unknown infrastructure resource: {k}"));
            }
            if !v.is_boolean() {
                err(format!("infrastructure.resources.{k} must be boolean"));
            }
        }
    }
    if is_true(at(p, &["infrastructure", "resources", "sandbox"])) {
        err("sandbox must stay disabled until the Sandbox PoC gate passes".into());
    }

    if let Some(provs) = at(p, &["providers"]).and_then(Value::as_object) {
        for name in provs.keys() {
            if !KNOWN_PROVIDERS.contains(&name.as_str()) {
                err(format!("unknown provider: {name}"));
            }
        }
    }
    match at(p, &["providers", "tencent"]).filter(|t| truthy(Some(t))) {
        None => err("providers.tencent is required".into()),
        Some(t) => {
            if !eq_str(at(t, &["role"]), "primary") {
                err("providers.tencent.role must be \"primary\"".into());
            }
            if !is_bool(at(t, &["enabled"])) {
                err("providers.tencent.enabled must be boolean".into());
            }
            if !is_true(at(t, &["hard_quota_required"])) {
                err("providers.tencent.hard_quota_required must be true".into());
            }
            if at(t, &["quota"]).is_some() {
                err(
                    "providers.tencent.quota is replaced by free_tier.resources.model_tokens"
                        .into(),
                );
            }
            if arr(at(t, &["allowed_models"])).is_none() {
                err("providers.tencent.allowed_models must be an array".into());
            }
        }
    }
    if let Some(s) = at(p, &["providers", "studio"]).filter(|s| truthy(Some(s))) {
        validate_studio(s, &mut err);
    }
    if let Some(m) = at(p, &["providers", "modal"]).filter(|m| truthy(Some(m))) {
        validate_modal(m, &mut err);
    }
    if let Some(a) = at(p, &["providers", "alibaba"]).filter(|a| truthy(Some(a))) {
        if !eq_str(at(a, &["role"]), "fallback") {
            err("providers.alibaba.role must be \"fallback\"".into());
        }
        if !is_bool(at(a, &["enabled"])) {
            err("providers.alibaba.enabled must be boolean".into());
        }
        if !is_false(at(a, &["auto_enable"])) {
            err("providers.alibaba.auto_enable must be false".into());
        }
        if !eq_str(at(a, &["region"]), ALIBABA_REGION) {
            err(format!(
                "providers.alibaba.region must be \"{ALIBABA_REGION}\""
            ));
        }
        if !eq_str(at(a, &["service"]), "model-studio") {
            err("providers.alibaba.service must be \"model-studio\"".into());
        }
        if !is_true(at(a, &["inference_only"])) {
            err("providers.alibaba.inference_only must be true".into());
        }
        if let Some(req) = at(a, &["requirements"]).and_then(Value::as_object) {
            for (k, v) in req {
                if v != &Value::Bool(true) {
                    err(format!("providers.alibaba.requirements.{k} must be true"));
                }
            }
        }
        for k in ALIBABA_REQUIRED {
            if !is_true(at(a, &["requirements", k])) {
                err(format!("providers.alibaba.requirements.{k} is required"));
            }
        }
        match arr(at(a, &["allowed_models"])) {
            None => err("providers.alibaba.allowed_models must be an array".into()),
            Some(m) if m.len() > ALIBABA_KEY_MAX_MODELS => err(format!(
                "providers.alibaba.allowed_models exceeds {ALIBABA_KEY_MAX_MODELS}"
            )),
            _ => {}
        }
        for f in REQUIRED_ALIBABA_FORBIDDEN {
            if !arr_has_str(at(a, &["forbidden"]), f) {
                err(format!("providers.alibaba.forbidden must include \"{f}\""));
            }
        }
    }

    let r = |k: &[&str]| at(p, &[&["routing"], k].concat()).cloned();
    if !eq_str(r(&["strategy"]).as_ref(), "primary_then_fallback") {
        err("routing.strategy must be \"primary_then_fallback\"".into());
    }
    match arr(r(&["order"]).as_ref()).filter(|o| !o.is_empty()) {
        None => err("routing.order must be a non-empty array".into()),
        Some(order) => {
            for o in order {
                if !o
                    .as_str()
                    .is_some_and(|s| ROUTE_TARGETS.iter().any(|(t, _)| *t == s))
                {
                    err(format!(
                        "routing.order contains unsupported target: {}",
                        js_string(o)
                    ));
                }
            }
            // Tencent is primary: the order starts with a Tencent target (the self-hosted
            // Cloud Studio GPU may come first) and tencent.models precedes any fallback.
            let pos = |t: &str| order.iter().position(|o| o.as_str() == Some(t));
            if !matches!(order[0].as_str(), Some("tencent.models" | "tencent.studio")) {
                err("routing.order must start with tencent.models (Tencent is primary)".into());
            }
            match (pos("tencent.models"), pos("alibaba.model_studio")) {
                (None, _) => err("routing.order must include tencent.models".into()),
                (Some(t), Some(a)) if a < t => {
                    err("routing.order must try tencent.models before alibaba.model_studio".into())
                }
                _ => {}
            }
        }
    }
    for f in [
        "fallback_on_refusal",
        "fallback_on_unknown_billing",
        "fallback_after_partial_stream",
    ] {
        if !is_false(r(&[f]).as_ref()) {
            err(format!("routing.{f} must be false"));
        }
    }
    if !is_true(r(&["require_capability_match"]).as_ref()) {
        err("routing.require_capability_match must be true".into());
    }
    if !int(r(&["max_retries"]).as_ref()).is_some_and(|n| (0..=1).contains(&n)) {
        err("routing.max_retries must be 0 or 1".into());
    }
    if !(eq_str(r(&["exhaustion", "action"]).as_ref(), "reject")
        && num_eq(r(&["exhaustion", "http_status"]).as_ref(), 503.0)
        && eq_str(
            r(&["exhaustion", "error"]).as_ref(),
            "ZERO_COST_CAPACITY_EXHAUSTED",
        ))
    {
        err("routing.exhaustion must reject with 503 ZERO_COST_CAPACITY_EXHAUSTED".into());
    }

    for k in LIMIT_KEYS {
        if !int(at(p, &["limits", k])).is_some_and(|n| n > 0) {
            err(format!("limits.{k} must be a positive integer"));
        }
    }
    if let Some(t) = at(p, &["limits", "default_thinking"])
        && !matches!(t.as_str(), Some("enabled" | "disabled"))
    {
        err("limits.default_thinking must be enabled or disabled".into());
    }
    if num(at(p, &["limits", "max_body_bytes"])).is_some_and(|n| n > 6_000_000.0) {
        err("limits.max_body_bytes exceeds the Cloud Functions 6 MB body limit".into());
    }
    crate::free_tier::validate(p, &mut err);

    PolicyCheck {
        ok: errors.is_empty(),
        errors,
    }
}

/// `providers.studio`: a self-hosted Ollama on the Cloud Studio free GPU workspace. The gateway
/// cannot start or stop that workspace (the free GPU tier has no API), so the GPU-minute cap is
/// enforced by the watchdog inside it; the policy only fixes the numbers it must obey.
fn validate_studio(s: &Value, err: &mut impl FnMut(String)) {
    if !eq_str(at(s, &["role"]), "self_hosted") {
        err("providers.studio.role must be \"self_hosted\"".into());
    }
    if !is_bool(at(s, &["enabled"])) {
        err("providers.studio.enabled must be boolean".into());
    }
    if !eq_str(at(s, &["service"]), "cloud-studio-free-gpu") {
        err("providers.studio.service must be \"cloud-studio-free-gpu\"".into());
    }
    if arr(at(s, &["allowed_models"])).is_none() {
        err("providers.studio.allowed_models must be an array".into());
    }
    match int(at(s, &["gpu_free_minutes_monthly"])) {
        Some(m) if (1..=STUDIO_OFFICIAL_FREE_MINUTES).contains(&m) => {}
        _ => err(format!(
            "providers.studio.gpu_free_minutes_monthly must be 1..={STUDIO_OFFICIAL_FREE_MINUTES} (official free limit)"
        )),
    }
    if !int(at(s, &["idle_stop_minutes"]))
        .is_some_and(|m| (1..=STUDIO_IDLE_MINUTES_MAX).contains(&m))
    {
        err(format!(
            "providers.studio.idle_stop_minutes must be 1..={STUDIO_IDLE_MINUTES_MAX}"
        ));
    }
    if !eq_str(at(s, &["quota_source"]), STUDIO_SOURCE) {
        err(format!(
            "providers.studio.quota_source must be {STUDIO_SOURCE}"
        ));
    }
}

/// `providers.modal`: llama.cpp on a Modal GPU, paid from the Starter plan's monthly credit. The
/// app (modal_llm/app.py) meters its own cost and refuses GPU work at credit × safety ratio; the
/// Modal workspace budget and a $0 spend limit are the hard stop (checked through evidence).
fn validate_modal(m: &Value, err: &mut impl FnMut(String)) {
    if !eq_str(at(m, &["role"]), "self_hosted") {
        err("providers.modal.role must be \"self_hosted\"".into());
    }
    if !is_bool(at(m, &["enabled"])) {
        err("providers.modal.enabled must be boolean".into());
    }
    if !eq_str(at(m, &["service"]), "modal-starter-credits") {
        err("providers.modal.service must be \"modal-starter-credits\"".into());
    }
    if arr(at(m, &["allowed_models"])).is_none() {
        err("providers.modal.allowed_models must be an array".into());
    }
    if !num(at(m, &["monthly_credit_usd"]))
        .is_some_and(|c| c > 0.0 && c <= MODAL_STARTER_CREDIT_USD)
    {
        err(format!(
            "providers.modal.monthly_credit_usd must be in (0, {MODAL_STARTER_CREDIT_USD}] (Starter credit)"
        ));
    }
    if !int(at(m, &["idle_stop_seconds"]))
        .is_some_and(|s| (MODAL_IDLE_SECONDS_MIN..=MODAL_IDLE_SECONDS_MAX).contains(&s))
    {
        err(format!(
            "providers.modal.idle_stop_seconds must be {MODAL_IDLE_SECONDS_MIN}..={MODAL_IDLE_SECONDS_MAX}"
        ));
    }
    if !num_eq(at(m, &["max_containers"]), 1.0) {
        err("providers.modal.max_containers must be 1".into());
    }
    if !eq_str(at(m, &["quota_source"]), MODAL_SOURCE) {
        err(format!(
            "providers.modal.quota_source must be {MODAL_SOURCE}"
        ));
    }
}

/// Dollars the Modal app may meter per month: credit (≤ Starter credit) × `budget_safety_ratio`.
pub fn modal_usd_cap(policy: &Value) -> f64 {
    let ratio = num(at(policy, &["billing", "budget_safety_ratio"])).unwrap_or(0.0);
    let c = num(at(policy, &["providers", "modal", "monthly_credit_usd"]))
        .unwrap_or(0.0)
        .clamp(0.0, MODAL_STARTER_CREDIT_USD);
    (c * ratio * 100.0).floor() / 100.0
}

/// GPU minutes the watchdog may use per month: official free minutes × `budget_safety_ratio`.
pub fn studio_minute_cap(policy: &Value) -> i64 {
    let ratio = num(at(policy, &["billing", "budget_safety_ratio"])).unwrap_or(0.0);
    let m = int(at(
        policy,
        &["providers", "studio", "gpu_free_minutes_monthly"],
    ))
    .unwrap_or(0)
    .min(STUDIO_OFFICIAL_FREE_MINUTES);
    (m as f64 * ratio).floor() as i64
}

fn js_string(v: &Value) -> String {
    v.as_str().map_or_else(|| v.to_string(), str::to_owned)
}

/// Map routing.order entries to provider names.
pub fn route_providers(policy: &Value) -> Vec<&'static str> {
    arr(at(policy, &["routing", "order"]))
        .map(|o| {
            o.iter()
                .filter_map(|x| x.as_str())
                .filter_map(|s| ROUTE_TARGETS.iter().find(|(t, _)| *t == s).map(|(_, p)| *p))
                .collect()
        })
        .unwrap_or_default()
}

fn time_of(v: Option<&Value>) -> Option<i64> {
    str_of(v).and_then(parse_ms)
}

/// Evidence timestamp must exist, not be in the future, and be at most `max_age` old.
pub fn is_fresh(ts: Option<&Value>, now: i64, max_age: i64) -> bool {
    match time_of(ts) {
        None => false,
        Some(t) if t > now + CLOCK_SKEW_MS => false,
        Some(t) => now - t <= max_age,
    }
}

fn fresh(ts: Option<&Value>, now: i64) -> bool {
    is_fresh(ts, now, EVIDENCE_MAX_AGE_MS)
}

/// A bound card is tolerated only when it is a capped virtual/prepaid card within policy (Tencent
/// refuses all write APIs until a card is added). The card limit is then the hard worst case;
/// the cost guard keeps actual spend at 0.
pub fn check_payment_card(t: &Value, policy: &Value, now: i64) -> Option<&'static str> {
    let bound = at(t, &["payment_method_bound"]);
    if is_false(bound) {
        return None;
    }
    if !is_true(bound) {
        return Some("tencent_payment_method_bound");
    }
    let rule = at(policy, &["billing", "payment_card"]).filter(|r| r.is_object());
    let Some(rule) = rule.filter(|r| eq_str(at(r, &["allowed"]), "capped_only")) else {
        return Some("tencent_payment_method_bound");
    };
    if let Some(r) = check_capped_card(at(t, &["payment_card"]), rule, now) {
        return Some(r);
    }
    // Billing Center -> Account Info -> "Auto Payment" makes Tencent pull money from the card on its own.
    if !is_false(at(t, &["auto_payment"])) {
        return Some("tencent_auto_payment_enabled");
    }
    None
}

/// The card itself: an allowed capped type, a hard limit within policy, no auto top-up, fresh.
fn check_capped_card(c: Option<&Value>, rule: &Value, now: i64) -> Option<&'static str> {
    let Some(c) = c.filter(|c| c.is_object()) else {
        return Some("payment_card_undocumented");
    };
    if !str_of(at(c, &["type"])).is_some_and(|ty| arr_has_str(at(rule, &["allowed_types"]), ty)) {
        return Some("payment_card_not_capped_type");
    }
    let max = num(at(rule, &["max_limit_usd"]));
    if !num(at(c, &["spend_limit_usd"])).is_some_and(|l| l >= 0.0 && max.is_some_and(|m| l <= m)) {
        return Some("payment_card_limit_too_high");
    }
    if !is_false(at(c, &["auto_top_up"])) {
        return Some("payment_card_auto_top_up");
    }
    if !fresh(at(c, &["verified_at"]), now) {
        return Some("payment_card_evidence_stale");
    }
    None
}

/// Modal account evidence. Modal needs a card before any GPU runs, so the card must be capped,
/// the workspace budget must not exceed the credit, and the spend limit (net charges after
/// credits) must be 0: past the credit Modal stops the work instead of charging the card.
pub fn check_modal_evidence(m: Option<&Value>, now: i64, policy: &Value) -> Option<&'static str> {
    let Some(m) = m.filter(|m| m.is_object()) else {
        return Some("no_modal_evidence");
    };
    if !eq_str(at(m, &["plan"]), "starter") {
        return Some("modal_plan_not_starter");
    }
    if !num_eq(at(m, &["spend_limit_usd"]), 0.0) {
        return Some("modal_spend_limit_not_zero");
    }
    let credit = num(at(policy, &["providers", "modal", "monthly_credit_usd"])).unwrap_or(0.0);
    if !num(at(m, &["workspace_budget_usd"])).is_some_and(|b| b > 0.0 && b <= credit) {
        return Some("modal_budget_above_credit");
    }
    if is_true(at(m, &["payment_method_bound"])) {
        let Some(rule) = at(policy, &["billing", "payment_card"])
            .filter(|r| r.is_object() && eq_str(at(r, &["allowed"]), "capped_only"))
        else {
            return Some("modal_payment_method_bound");
        };
        if let Some(r) = check_capped_card(at(m, &["payment_card"]), rule, now) {
            return Some(r);
        }
    } else if !is_false(at(m, &["payment_method_bound"])) {
        return Some("modal_payment_method_bound");
    }
    if !fresh(at(m, &["verified_at"]), now) {
        return Some("modal_evidence_stale");
    }
    if !operator_ok(m) {
        return Some("modal_evidence_no_operator");
    }
    None
}

fn operator_ok(v: &Value) -> bool {
    str_of(at(v, &["operator"])).is_some_and(|o| !o.is_empty() && o != "REPLACE_ME")
}

pub fn check_tencent_evidence(t: Option<&Value>, now: i64, policy: &Value) -> Option<&'static str> {
    let Some(t) = t.filter(|t| t.is_object()) else {
        return Some("no_tencent_evidence");
    };
    if !eq_str(at(t, &["plan"]), "free") {
        return Some("tencent_plan_not_free");
    }
    if let Some(r) = check_payment_card(t, policy, now) {
        return Some(r);
    }
    if !is_false(at(t, &["auto_renew"])) {
        return Some("tencent_auto_renew_not_disabled");
    }
    if !fresh(at(t, &["verified_at"]), now) {
        return Some("tencent_evidence_stale");
    }
    if !fresh(at(t, &["pricing_verified_at"]), now) {
        return Some("tencent_pricing_unverified");
    }
    if !operator_ok(t) {
        return Some("tencent_evidence_no_operator");
    }
    None
}

pub fn check_alibaba_account(a: Option<&Value>, now: i64) -> Option<&'static str> {
    let Some(a) = a.filter(|a| a.is_object()) else {
        return Some("no_alibaba_evidence");
    };
    if !is_true(at(a, &["dedicated_account"])) {
        return Some("alibaba_account_not_dedicated");
    }
    if !is_false(at(a, &["arrears"])) {
        return Some("alibaba_account_arrears_unknown");
    }
    if !eq_str(at(a, &["region"]), ALIBABA_REGION) {
        return Some("alibaba_wrong_region");
    }
    if !fresh(at(a, &["verified_at"]), now) {
        return Some("alibaba_evidence_stale");
    }
    if !operator_ok(a) {
        return Some("alibaba_evidence_no_operator");
    }
    if arr(at(a, &["models"])).is_none() {
        return Some("alibaba_models_missing");
    }
    None
}

pub fn check_alibaba_model_evidence(
    m: Option<&Value>,
    account: &Value,
    now: i64,
) -> Option<&'static str> {
    let Some(m) = m.filter(|m| truthy(Some(m))) else {
        return Some("no_model_evidence");
    };
    if !eq_str(at(m, &["region"]), ALIBABA_REGION) {
        return Some("model_wrong_region");
    }
    if !is_true(at(m, &["free_quota_only"])) {
        return Some("free_quota_only_not_enabled");
    }
    if !time_of(at(m, &["free_quota_only_enabled_at"]))
        .is_some_and(|t| now - t >= SWITCH_PROPAGATION_MS)
    {
        return Some("free_quota_only_not_propagated");
    }
    if !fresh(at(m, &["verified_at"]), now) {
        return Some("model_evidence_stale");
    }
    if !time_of(at(m, &["expires_at"])).is_some_and(|e| e > now) {
        return Some("free_quota_expired");
    }
    if !int(at(m, &["free_tokens"])).is_some_and(|n| n > 0) {
        return Some("free_tokens_invalid");
    }
    if !eq_str(at(m, &["key_scope"]), "custom") {
        return Some("api_key_not_custom_scoped");
    }
    let model = at(m, &["model"]).cloned().unwrap_or(Value::Null);
    let Some(keys) = arr(at(m, &["key_models"])).filter(|k| k.contains(&model)) else {
        return Some("api_key_scope_excludes_model");
    };
    if keys.len() > ALIBABA_KEY_MAX_MODELS {
        return Some("api_key_scope_too_wide");
    }
    // The key must not be able to call any model that lacks its own free-only evidence.
    let evidenced: Vec<&Value> = arr(at(account, &["models"]))
        .map(|ms| {
            ms.iter()
                .filter(|x| is_true(at(x, &["free_quota_only"])))
                .filter_map(|x| at(x, &["model"]))
                .collect()
        })
        .unwrap_or_default();
    if !keys.iter().all(|k| evidenced.contains(&k)) {
        return Some("api_key_scope_includes_unverified_model");
    }
    let shot = str_of(at(m, &["screenshot_sha256"]));
    if !shot.is_some_and(|s| is_hex(s, 64) && !s.bytes().all(|c| c == b'0')) {
        return Some("missing_screenshot_hash");
    }
    None
}

#[derive(Debug, Clone, PartialEq)]
pub struct Admission {
    pub admitted: bool,
    pub reason: &'static str,
}

impl Admission {
    fn deny(reason: &'static str) -> Self {
        Self {
            admitted: false,
            reason,
        }
    }
    fn from(r: Option<&'static str>) -> Self {
        r.map_or(
            Self {
                admitted: true,
                reason: "ok",
            },
            Self::deny,
        )
    }
    pub fn to_json(&self) -> Value {
        json!({ "admitted": self.admitted, "reason": self.reason })
    }
}

/// Runtime admission for one provider/model pair. `env` is a JSON object of strings.
pub fn admit_provider(
    provider: &str,
    model: &str,
    policy: &Value,
    evidence: &Value,
    env: &Value,
    now: i64,
) -> Admission {
    if !validate_policy(policy).ok {
        return Admission::deny("policy_invalid");
    }
    let Some(cfg) = at(policy, &["providers", provider]).filter(|c| truthy(Some(c))) else {
        return Admission::deny("unknown_provider");
    };
    if !is_true(at(cfg, &["enabled"])) {
        return Admission::deny("provider_disabled");
    }
    if !arr_has_str(at(cfg, &["allowed_models"]), model) {
        return Admission::deny("model_not_allowlisted");
    }
    match provider {
        "tencent" => {
            if !eq_str(at(env, &["TENCENT_LIVE"]), "1") {
                return Admission::deny("live_flag_off");
            }
            Admission::from(check_tencent_evidence(
                at(evidence, &["tencent"]),
                now,
                policy,
            ))
        }
        // Same Tencent account as Makers: the account must still pass the Tencent checks.
        "studio" => {
            if !eq_str(at(env, &["STUDIO_LIVE"]), "1") {
                return Admission::deny("live_flag_off");
            }
            Admission::from(check_tencent_evidence(
                at(evidence, &["tencent"]),
                now,
                policy,
            ))
        }
        // A separate Modal account: its own evidence, not Tencent's.
        "modal" => {
            if !eq_str(at(env, &["MODAL_LIVE"]), "1") {
                return Admission::deny("live_flag_off");
            }
            Admission::from(check_modal_evidence(at(evidence, &["modal"]), now, policy))
        }
        "alibaba" => {
            if !eq_str(at(env, &["ALIBABA_LIVE"]), "1") {
                return Admission::deny("live_flag_off");
            }
            let acct = at(evidence, &["alibaba"]);
            if let Some(r) = check_alibaba_account(acct, now) {
                return Admission::deny(r);
            }
            let acct = acct.expect("checked above");
            let m = arr(at(acct, &["models"]))
                .and_then(|ms| ms.iter().find(|x| eq_str(at(x, &["model"]), model)));
            Admission::from(check_alibaba_model_evidence(m, acct, now))
        }
        _ => Admission::deny("unknown_provider"),
    }
}

/// Parse evidence JSON. Returns `None` (deny) on any problem or a schema_version other than 1.
pub fn parse_evidence(raw: &str) -> Option<Value> {
    if raw.trim().is_empty() {
        return None;
    }
    let e: Value = serde_json::from_str(raw).ok()?;
    num_eq(at(&e, &["schema_version"]), 1.0).then_some(e)
}

#[cfg(test)]
mod tests;
