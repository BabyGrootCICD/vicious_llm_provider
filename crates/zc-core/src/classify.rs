//! Upstream error classification (port of the provider classifiers). Conservative: anything
//! that might be billing-related stops routing instead of falling back.

use crate::json::at;
use serde_json::{Value, json};

pub const FREE_TIER_ONLY_CODE: &str = "AllocationQuota.FreeTierOnly";

#[derive(Debug, Clone, PartialEq)]
pub struct Failure {
    /// quota_exhausted | unavailable | billing | auth | client_error
    pub kind: &'static str,
    pub code: Option<String>,
    /// "model" | "provider": persisted kill switch.
    pub disable: Option<&'static str>,
}

impl Failure {
    fn new(kind: &'static str, code: Option<String>, disable: Option<&'static str>) -> Self {
        Self {
            kind,
            code,
            disable,
        }
    }
    pub fn to_json(&self) -> Value {
        json!({ "kind": self.kind, "code": self.code, "disable": self.disable })
    }
}

/// Tencent's gateway error codes are not documented.
pub fn classify_tencent(status: i64, code: Option<&str>) -> Failure {
    let c = code.map(str::to_owned);
    match status {
        401 => Failure::new("auth", c, Some("provider")),
        402 | 403 => Failure::new("billing", c, Some("provider")),
        429 => Failure::new("quota_exhausted", c, None),
        s if s >= 500 => Failure::new("unavailable", c, None),
        _ => Failure::new("client_error", c, None),
    }
}

pub fn classify_alibaba(status: i64, code: Option<&str>) -> Failure {
    let c = code.unwrap_or("").to_owned();
    let lc = c.to_lowercase();
    // Free quota exhausted with "Free quota only" enabled: documented HTTP 403. Retire that model.
    if c == FREE_TIER_ONLY_CODE {
        return Failure::new("quota_exhausted", Some(c), Some("model"));
    }
    // Any arrears/billing signal: the whole account is suspect. Stop and do not fall back.
    if status == 402
        || ["arrear", "overdue", "billing", "payment", "balance"]
            .iter()
            .any(|w| lc.contains(w))
    {
        return Failure::new("billing", Some(c), Some("provider"));
    }
    if status == 401 || lc.contains("invalidapikey") {
        return Failure::new("auth", Some(c), Some("provider"));
    }
    // Other 403s (key scope / access denied) are unexplained: treat as unknown billing state.
    if status == 403 {
        return Failure::new("billing", Some(c), Some("provider"));
    }
    if status == 429 || status >= 500 {
        return Failure::new("unavailable", Some(c), None);
    }
    Failure::new("client_error", Some(c), None)
}

/// Self-hosted Ollama behind the workspace proxy (studio/proxy.py) or a tunnel. Nothing here is
/// billed per request, and a stopped workspace (tunnel 502/530, 404 for a missing model) must
/// fall back to Makers instead of failing the request. A bad token falls back too, without a
/// persistent kill switch: fixing the secret is enough.
pub fn classify_studio(status: i64, code: Option<&str>) -> Failure {
    let c = code.map(str::to_owned);
    match status {
        401 | 403 => Failure::new("auth", c, None),
        404 | 408 | 429 => Failure::new("unavailable", c, None),
        s if s >= 500 => Failure::new("unavailable", c, None),
        _ => Failure::new("client_error", c, None),
    }
}

/// llama.cpp on Modal behind modal_llm/app.py. The app answers 503 `modal_budget_exhausted` once
/// its credit meter reaches the cap: that is quota exhaustion (next route, no retry, no kill
/// switch: the credit resets next month). Cold starts, timeouts and 5xx fall back like studio.
pub fn classify_modal(status: i64, code: Option<&str>) -> Failure {
    let c = code.map(str::to_owned);
    match (status, code) {
        (503, Some("modal_budget_exhausted")) => Failure::new("quota_exhausted", c, None),
        (401 | 403, _) => Failure::new("auth", c, None),
        (404 | 408 | 429, _) => Failure::new("unavailable", c, None),
        (s, _) if s >= 500 || s == 0 => Failure::new("unavailable", c, None),
        _ => Failure::new("client_error", c, None),
    }
}

pub fn classify(provider: &str, status: i64, code: Option<&str>) -> Failure {
    match provider {
        "alibaba" => classify_alibaba(status, code),
        "studio" => classify_studio(status, code),
        "modal" => classify_modal(status, code),
        _ => classify_tencent(status, code),
    }
}

/// `String(body.error?.code ?? body.code ?? body.error?.type ?? null)`, or `None`.
pub fn extract_error_code(body: &Value) -> Option<String> {
    if !body.is_object() {
        return None;
    }
    let present = |v: Option<&Value>| v.filter(|v| !v.is_null()).cloned();
    let c = present(at(body, &["error", "code"]))
        .or_else(|| present(at(body, &["code"])))
        .or_else(|| present(at(body, &["error", "type"])))?;
    Some(match c {
        Value::String(s) => s,
        Value::Number(n) => n
            .as_f64()
            .filter(|f| f.fract() == 0.0 && f.abs() < 1e21)
            .map_or_else(|| n.to_string(), |f| format!("{}", f as i64)),
        Value::Bool(b) => b.to_string(),
        Value::Object(_) => "[object Object]".into(),
        other => other.to_string(),
    })
}

/// Only Singapore endpoints have free quota. The workspace domain is recommended; the
/// dashscope-intl domain stops receiving new features after 2026-09-30.
pub fn is_allowed_alibaba_base_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let path_ok = |p: &str| p == "/compatible-mode/v1" || p == "/compatible-mode/v1/";
    if let Some(p) = rest.strip_prefix("dashscope-intl.aliyuncs.com") {
        return path_ok(p);
    }
    let Some(dot) = rest.find('.') else {
        return false;
    };
    let (label, after) = rest.split_at(dot);
    !label.is_empty()
        && label
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && after
            .strip_prefix(".ap-southeast-1.maas.aliyuncs.com")
            .is_some_and(path_ok)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tencent() {
        assert_eq!(
            classify_tencent(401, None),
            Failure::new("auth", None, Some("provider"))
        );
        assert_eq!(classify_tencent(402, Some("x")).kind, "billing");
        assert_eq!(classify_tencent(403, None).disable, Some("provider"));
        assert_eq!(classify_tencent(429, None).kind, "quota_exhausted");
        assert_eq!(classify_tencent(503, None).kind, "unavailable");
        assert_eq!(classify_tencent(400, None).kind, "client_error");
    }

    #[test]
    fn modal_cap_is_quota_exhaustion_and_cold_start_falls_back() {
        let f = classify("modal", 503, Some("modal_budget_exhausted"));
        assert_eq!(f.kind, "quota_exhausted");
        assert!(f.disable.is_none());
        for s in [0, 404, 408, 429, 500, 502, 503, 504] {
            let f = classify("modal", s, Some("x"));
            assert_eq!(f.kind, "unavailable", "{s}");
            assert!(f.disable.is_none());
        }
        assert_eq!(classify("modal", 401, None).kind, "auth");
        assert!(classify("modal", 401, None).disable.is_none());
        assert_eq!(classify("modal", 400, None).kind, "client_error");
    }

    #[test]
    fn studio_falls_back_and_never_kills() {
        for s in [404, 408, 429, 500, 502, 530] {
            let f = classify("studio", s, None);
            assert_eq!((f.kind, f.disable), ("unavailable", None), "{s}");
        }
        let f = classify("studio", 401, None);
        assert_eq!((f.kind, f.disable), ("auth", None));
        assert_eq!(classify("studio", 402, None).kind, "client_error");
        assert_eq!(classify("studio", 400, None).kind, "client_error");
    }

    #[test]
    fn alibaba() {
        assert_eq!(
            classify_alibaba(403, Some(FREE_TIER_ONLY_CODE)),
            Failure::new(
                "quota_exhausted",
                Some(FREE_TIER_ONLY_CODE.into()),
                Some("model")
            )
        );
        assert_eq!(classify_alibaba(400, Some("Arrearage")).kind, "billing");
        assert_eq!(classify_alibaba(402, None).kind, "billing");
        assert_eq!(classify_alibaba(400, Some("InvalidApiKey")).kind, "auth");
        assert_eq!(classify_alibaba(403, Some("AccessDenied")).kind, "billing");
        assert_eq!(
            classify_alibaba(429, Some("Throttling")).kind,
            "unavailable"
        );
        assert_eq!(
            classify_alibaba(500, None),
            Failure::new("unavailable", Some(String::new()), None)
        );
        assert_eq!(
            classify_alibaba(400, Some("InvalidParameter")).kind,
            "client_error"
        );
    }

    #[test]
    fn error_codes() {
        assert_eq!(
            extract_error_code(&json!({ "error": { "code": "a", "type": "t" } })).as_deref(),
            Some("a")
        );
        assert_eq!(
            extract_error_code(&json!({ "code": 400 })).as_deref(),
            Some("400")
        );
        assert_eq!(
            extract_error_code(&json!({ "error": { "type": "t" } })).as_deref(),
            Some("t")
        );
        assert_eq!(extract_error_code(&json!({ "error": "plain" })), None);
        assert_eq!(extract_error_code(&json!("x")), None);
        assert_eq!(extract_error_code(&Value::Null), None);
    }

    #[test]
    fn singapore_url_allowlist() {
        assert!(is_allowed_alibaba_base_url(
            "https://ws-abc123.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"
        ));
        assert!(is_allowed_alibaba_base_url(
            "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/"
        ));
        for bad in [
            "http://dashscope-intl.aliyuncs.com/compatible-mode/v1",
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
            "https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
            "https://a.b.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
            "https://WS.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
            "https://ws.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat",
            "",
        ] {
            assert!(!is_allowed_alibaba_base_url(bad), "{bad}");
        }
    }
}
