//! Shared test fixtures (mirrors the old `tests/helpers.js`). Compiled only for tests or with
//! the `testkit` feature.

use crate::time::{DAY, HOUR, parse_ms, to_iso};
use serde_json::{Value, json};

pub const SHIPPED_POLICY: &str = include_str!("../../../config/policy.json");
pub const SHIPPED_REGISTRY: &str = include_str!("../../../config/model-registry.json");
pub const TOKEN: &str = "test-token-0123456789abcdef";

pub fn now() -> i64 {
    parse_ms("2026-11-28T12:00:00Z").unwrap()
}

pub fn iso(ms: i64) -> String {
    to_iso(ms)
}

pub fn base_policy() -> Value {
    serde_json::from_str(SHIPPED_POLICY).unwrap()
}

/// Policy with both providers enabled and one allowlisted model each (test-only).
pub fn live_policy() -> Value {
    let mut p = base_policy();
    p["providers"]["tencent"]["enabled"] = json!(true);
    p["providers"]["tencent"]["allowed_models"] = json!(["@makers/test-model"]);
    p["providers"]["alibaba"]["enabled"] = json!(true);
    p["providers"]["alibaba"]["allowed_models"] = json!(["qwen-test"]);
    p
}

pub fn valid_evidence_at(now: i64) -> Value {
    json!({
        "schema_version": 1,
        "tencent": { "plan": "free", "payment_method_bound": false, "auto_renew": false,
                     "verified_at": iso(now - DAY), "pricing_verified_at": iso(now - DAY), "operator": "tester" },
        "alibaba": {
            "dedicated_account": true, "arrears": false, "region": "ap-southeast-1", "verified_at": iso(now - DAY), "operator": "tester",
            "models": [{
                "model": "qwen-test", "region": "ap-southeast-1", "free_quota_only": true,
                "free_quota_only_enabled_at": iso(now - 2 * HOUR), "free_tokens": 1_000_000, "expires_at": iso(now + 30 * DAY),
                "key_scope": "custom", "key_models": ["qwen-test"], "screenshot_sha256": "b".repeat(64), "verified_at": iso(now - DAY)
            }]
        }
    })
}

pub fn valid_evidence() -> Value {
    valid_evidence_at(now())
}

pub fn live_env() -> Value {
    json!({ "TENCENT_LIVE": "1", "ALIBABA_LIVE": "1" })
}
