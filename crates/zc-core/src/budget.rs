//! Pure parts of the gateway-side token ledger (port of `src/budget.js`). The I/O (Blob store,
//! local file) stays with the caller; every decision about keys, limits, reservations and
//! settlement is made here. Any unreadable ledger value means deny.
//!
//! The ledger is not transactional (Blob has no compare-and-swap). We reserve the worst case
//! (prompt estimate + max output tokens) before each call; the 20% headroom absorbs races.

use crate::free_tier;
use crate::json::{arr, at, int, num};
use serde_json::Value;

/// Self-hosted Studio tokens cost nothing (the GPU time is capped by the workspace watchdog);
/// this only bounds the ledger counter.
pub const STUDIO_TOKEN_CAP: i64 = 1_000_000_000_000;

/// Token cap for one provider/model: documented free quota × `budget_safety_ratio`.
pub fn limit_for(policy: &Value, evidence: &Value, provider: &str, model: &str) -> i64 {
    let ratio = num(at(policy, &["billing", "budget_safety_ratio"])).unwrap_or(0.0);
    match provider {
        "tencent" => free_tier::cap(policy, "model_tokens"),
        // Modal dollars are capped by the app's own credit meter (modal_llm/meter.py).
        "studio" | "modal" => STUDIO_TOKEN_CAP,
        "alibaba" => arr(at(evidence, &["alibaba", "models"]))
            .and_then(|ms| {
                ms.iter()
                    .find(|m| at(m, &["model"]).and_then(Value::as_str) == Some(model))
            })
            .and_then(|m| int(at(m, &["free_tokens"])))
            .map_or(0, |t| (t as f64 * ratio).floor() as i64),
        _ => 0,
    }
}

/// `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn ledger_key(policy: &Value, provider: &str, model: &str, now: i64) -> String {
    if provider == "tencent" {
        return free_tier::key(policy, "model_tokens", now);
    }
    if provider == "studio" || provider == "modal" {
        let start = crate::time::to_iso(free_tier::cycle_start(policy, now));
        return format!(
            "budget/{provider}/{}/{}",
            encode_uri_component(model),
            &start[..10]
        );
    }
    format!("budget/{provider}/{}", encode_uri_component(model))
}

/// `Number(v)` for a stored ledger value (`null` = 0). `None` = unreadable.
pub fn ledger_number(raw: &Value) -> Option<f64> {
    let n = match raw {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => n.as_f64()?,
        Value::String(s) if s.trim().is_empty() => 0.0,
        Value::String(s) => s.trim().parse().ok()?,
        _ => return None,
    };
    n.is_finite().then_some(n)
}

#[derive(Debug, Clone, PartialEq)]
pub enum Reserve {
    /// Write `new_used` to `key`, then call the provider.
    Ok {
        key: String,
        new_used: f64,
    },
    Denied(&'static str),
}

/// Decide a reservation of `tokens` given the current ledger value at `key`.
pub fn reserve(limit: i64, key: &str, raw: &Value, tokens: i64) -> Reserve {
    if limit <= 0 {
        return Reserve::Denied("budget_exhausted");
    }
    match ledger_number(raw) {
        None => Reserve::Denied("ledger_unavailable"),
        Some(used) if used < 0.0 => Reserve::Denied("ledger_unavailable"),
        Some(used) if used + tokens as f64 > limit as f64 => Reserve::Denied("budget_exhausted"),
        Some(used) => Reserve::Ok {
            key: key.to_owned(),
            new_used: used + tokens as f64,
        },
    }
}

/// New ledger value after replacing a reservation with the actual usage, or `None` to keep
/// the (larger) reservation (unknown usage, unreadable ledger).
pub fn settle(raw: &Value, reserved: f64, actual: Option<f64>) -> Option<f64> {
    let actual = actual.filter(|a| a.is_finite() && *a >= 0.0)?;
    if actual == reserved {
        return None;
    }
    let used = ledger_number(raw)?;
    Some((used - reserved + actual).max(0.0))
}

/// Persistent kill switch key, e.g. after Alibaba returns `AllocationQuota.FreeTierOnly`.
pub fn disable_key(provider: &str, model: Option<&str>) -> String {
    match model.filter(|m| !m.is_empty()) {
        Some(m) => format!("disabled/{provider}/{}", encode_uri_component(m)),
        None => format!("disabled/{provider}"),
    }
}

/// Conservative token estimate: ~3 chars/token for the prompt plus the full output allowance.
pub fn estimate_tokens(body: &Value) -> i64 {
    let len = |k: &str| {
        let v = body
            .get(k)
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or(Value::Array(vec![]));
        serde_json::to_string(&v).map_or(0, |s| s.encode_utf16().count())
    };
    let prompt = len("messages") + len("tools");
    let out = body
        .get("max_completion_tokens")
        .filter(|v| !v.is_null())
        .or_else(|| body.get("max_tokens").filter(|v| !v.is_null()))
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    (prompt as f64 / 3.0).ceil() as i64 + out.ceil() as i64
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::*;
    use serde_json::json;

    #[test]
    fn limits_are_80_percent_of_the_documented_quota() {
        assert_eq!(
            limit_for(&base_policy(), &Value::Null, "tencent", "x"),
            400_000
        );
        assert_eq!(
            limit_for(&live_policy(), &valid_evidence(), "alibaba", "qwen-test"),
            800_000
        );
        assert_eq!(
            limit_for(&live_policy(), &valid_evidence(), "alibaba", "unknown"),
            0
        );
        assert_eq!(limit_for(&live_policy(), &Value::Null, "openai", "x"), 0);
    }

    #[test]
    fn keys() {
        // now() = 2026-11-28T12:00Z, before the 29th anchor: still in the October cycle.
        assert_eq!(
            ledger_key(&base_policy(), "tencent", "m", now()),
            "budget/tencent/model_tokens/2026-10-29"
        );
        let p = base_policy();
        assert_eq!(
            ledger_key(&p, "alibaba", "qwen/a b", now()),
            "budget/alibaba/qwen%2Fa%20b"
        );
        assert_eq!(
            disable_key("alibaba", Some("@m/x")),
            "disabled/alibaba/%40m%2Fx"
        );
        assert_eq!(disable_key("tencent", None), "disabled/tencent");
        assert_eq!(
            limit_for(&base_policy(), &Value::Null, "studio", "m"),
            STUDIO_TOKEN_CAP
        );
        let k = ledger_key(&base_policy(), "studio", "huihui_ai/x:3b", now());
        assert!(k.starts_with("budget/studio/huihui_ai%2Fx%3A3b/"), "{k}");
    }

    #[test]
    fn reserve_and_settle() {
        assert_eq!(
            reserve(100, "k", &Value::Null, 60),
            Reserve::Ok {
                key: "k".into(),
                new_used: 60.0
            }
        );
        assert_eq!(
            reserve(100, "k", &json!(60), 60),
            Reserve::Denied("budget_exhausted")
        );
        assert_eq!(
            reserve(100, "k", &json!(40), 60),
            Reserve::Ok {
                key: "k".into(),
                new_used: 100.0
            }
        );
        assert_eq!(
            reserve(0, "k", &Value::Null, 1),
            Reserve::Denied("budget_exhausted")
        );
        assert_eq!(
            reserve(100, "k", &json!("garbage"), 1),
            Reserve::Denied("ledger_unavailable")
        );
        assert_eq!(
            reserve(100, "k", &json!(-5), 1),
            Reserve::Denied("ledger_unavailable")
        );
        assert_eq!(
            reserve(100, "k", &json!({}), 1),
            Reserve::Denied("ledger_unavailable")
        );
        assert_eq!(settle(&json!(100), 60.0, Some(10.0)), Some(50.0));
        assert_eq!(settle(&json!(100), 60.0, Some(60.0)), None);
        assert_eq!(settle(&json!(100), 60.0, None), None);
        assert_eq!(settle(&json!(100), 60.0, Some(-1.0)), None);
        assert_eq!(settle(&json!(10), 60.0, Some(0.0)), Some(0.0));
        assert_eq!(settle(&json!("x"), 60.0, Some(1.0)), None);
    }

    #[test]
    fn estimate() {
        assert_eq!(
            estimate_tokens(&json!({ "messages": [], "max_tokens": 100 })),
            102
        );
        assert!(
            estimate_tokens(
                &json!({ "messages": [{ "role": "user", "content": "x".repeat(300) }], "max_tokens": 10 })
            ) > 100
        );
        assert_eq!(estimate_tokens(&json!({})), 2);
    }
}
