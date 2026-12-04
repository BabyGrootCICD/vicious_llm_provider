//! Small helpers used by scripts/deploy.sh and scripts/gh-secrets.sh (they replace the former
//! inline `node -e` snippets).

use serde_json::Value;
use std::collections::HashSet;
use zc_core::policy::{EVIDENCE_MAX_AGE_MS, is_fresh};

/// `tencent_live = <v>` in terraform.tfvars (replaced in place, or appended).
pub fn set_live(tfvars: &str, value: bool) -> String {
    let line = format!("tencent_live = {value}");
    let mut found = false;
    let mut out: Vec<String> = tfvars
        .lines()
        .map(|l| {
            let t = l.trim_start();
            if !found
                && t.starts_with("tencent_live")
                && t["tencent_live".len()..].trim_start().starts_with('=')
            {
                found = true;
                line.clone()
            } else {
                l.to_owned()
            }
        })
        .collect();
    if !found {
        out.push(line);
    }
    out.join("\n") + "\n"
}

/// Deployment ids from `scripts/iac.sh status` (a JSON array).
pub fn deployment_ids(status_json: &str) -> Vec<String> {
    serde_json::from_str::<Value>(status_json)
        .ok()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|d| d.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect()
}

/// State of the first Preview deployment not in `before`: `WAIT`, `FAILED <status>` or `URL <url>`.
pub fn preview_state(status_json: &str, before: &HashSet<String>) -> String {
    let list = serde_json::from_str::<Value>(status_json)
        .ok()
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();
    let Some(d) = list.iter().find(|d| {
        d.get("id")
            .and_then(Value::as_str)
            .is_some_and(|i| !before.contains(i))
            && d.get("env")
                .and_then(Value::as_str)
                .is_some_and(|e| e.to_lowercase().contains("preview"))
    }) else {
        return "WAIT".into();
    };
    let status = d
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_lowercase();
    if ["fail", "error", "cancel"]
        .iter()
        .any(|w| status.contains(w))
    {
        return format!(
            "FAILED {}",
            d.get("status").and_then(Value::as_str).unwrap_or("")
        );
    }
    let url = d.get("preview_url").and_then(Value::as_str).unwrap_or("");
    if !url.is_empty()
        && [
            "succ", "success", "deployed", "online", "ready", "finish", "done",
        ]
        .iter()
        .any(|w| status.contains(w))
    {
        return format!("URL {url}");
    }
    "WAIT".into()
}

/// The deploy-time evidence checklist (`scripts/deploy.sh check`). Returns (ok, message) rows.
pub fn evidence_checklist(evidence: &Value, now: i64) -> Vec<(bool, String)> {
    let t = evidence.get("tencent").cloned().unwrap_or(Value::Null);
    let fresh = |v: Option<&Value>| is_fresh(v, now, EVIDENCE_MAX_AGE_MS);
    let c = t.get("payment_card").cloned().unwrap_or(Value::Null);
    let card_ok = c
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(|ty| ty == "virtual" || ty == "prepaid")
        && c.get("spend_limit_usd")
            .and_then(Value::as_f64)
            .is_some_and(|l| l <= 5.0)
        && c.get("auto_top_up") == Some(&Value::Bool(false))
        && fresh(c.get("verified_at"));
    vec![
        (
            t.get("plan").and_then(Value::as_str) == Some("free"),
            "evidence: plan free".into(),
        ),
        (
            t.get("auto_renew") == Some(&Value::Bool(false)),
            "evidence: auto_renew false".into(),
        ),
        (
            fresh(t.get("verified_at")),
            format!(
                "evidence: verified_at fresh ({})",
                t.get("verified_at")
                    .and_then(Value::as_str)
                    .unwrap_or("missing")
            ),
        ),
        (
            t.get("payment_method_bound") == Some(&Value::Bool(true)),
            "evidence: payment_method_bound true (card bound -> Tencent write APIs unlock)".into(),
        ),
        (
            card_ok,
            "evidence: payment_card virtual/prepaid, limit <= 5 USD, no auto top-up, fresh".into(),
        ),
        (
            t.get("auto_payment") == Some(&Value::Bool(false)),
            "evidence: auto_payment false (Billing Center -> Account Info -> Auto Payment OFF)"
                .into(),
        ),
    ]
}

/// `a.b` >= `want` for dotted numeric versions (`1.16.0` >= `1.16`).
pub fn version_at_least(have: &str, want: &str) -> bool {
    let parse = |s: &str| {
        s.trim_start_matches('v')
            .split('.')
            .map(|p| p.parse::<u64>().unwrap_or(0))
            .collect::<Vec<_>>()
    };
    let (h, w) = (parse(have), parse(want));
    for i in 0..w.len().max(h.len()) {
        let (a, b) = (
            h.get(i).copied().unwrap_or(0),
            w.get(i).copied().unwrap_or(0),
        );
        if a != b {
            return a > b;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use zc_core::testkit::{iso, now};
    use zc_core::time::{DAY, HOUR};

    #[test]
    fn set_live_replaces_or_appends() {
        assert_eq!(
            set_live("a = 1\ntencent_live = false\n", true),
            "a = 1\ntencent_live = true\n"
        );
        assert_eq!(
            set_live("  tencent_live=true", false),
            "tencent_live = false\n"
        );
        assert_eq!(set_live("a = 1\n", true), "a = 1\ntencent_live = true\n");
        assert_eq!(
            set_live("tencent_live_extra = 1\n", true),
            "tencent_live_extra = 1\ntencent_live = true\n"
        );
    }

    #[test]
    fn deployments_and_preview_state() {
        let s = json!([
            { "id": "new", "env": "Preview", "status": "Success", "preview_url": "https://x.edgeone.dev" },
            { "id": "old", "env": "Preview", "status": "Success", "preview_url": "https://y" }
        ]).to_string();
        assert_eq!(deployment_ids(&s), vec!["new", "old"]);
        assert_eq!(deployment_ids("garbage"), Vec::<String>::new());
        let before: HashSet<String> = ["old".to_owned()].into();
        assert_eq!(preview_state(&s, &before), "URL https://x.edgeone.dev");
        let all: HashSet<String> = ["old".to_owned(), "new".to_owned()].into();
        assert_eq!(preview_state(&s, &all), "WAIT");
        let failed = json!([{ "id": "n", "env": "Preview", "status": "BuildFailed" }]).to_string();
        assert_eq!(
            preview_state(&failed, &HashSet::new()),
            "FAILED BuildFailed"
        );
        let building = json!([{ "id": "n", "env": "Preview", "status": "Building", "preview_url": "https://z" }]).to_string();
        assert_eq!(preview_state(&building, &HashSet::new()), "WAIT");
        let prod = json!([{ "id": "n", "env": "Production", "status": "Success", "preview_url": "https://z" }]).to_string();
        assert_eq!(preview_state(&prod, &HashSet::new()), "WAIT");
    }

    #[test]
    fn evidence_checklist_matches_the_deploy_gate() {
        let good = json!({ "tencent": { "plan": "free", "auto_renew": false, "verified_at": iso(now() - DAY), "payment_method_bound": true, "auto_payment": false,
            "payment_card": { "type": "virtual", "spend_limit_usd": 5, "auto_top_up": false, "verified_at": iso(now() - HOUR) } } });
        assert!(evidence_checklist(&good, now()).iter().all(|(ok, _)| *ok));
        let mut bad = good.clone();
        bad["tencent"]["auto_payment"] = json!(true);
        let rows = evidence_checklist(&bad, now());
        assert_eq!(rows.iter().filter(|(ok, _)| !ok).count(), 1);
        assert!(
            evidence_checklist(&json!({}), now())
                .iter()
                .all(|(ok, _)| !ok)
        );
    }

    #[test]
    fn versions() {
        assert!(version_at_least("1.16.0", "1.16"));
        assert!(version_at_least("1.17.2", "1.16"));
        assert!(version_at_least("2.0", "1.16"));
        assert!(!version_at_least("1.15.9", "1.16"));
        assert!(!version_at_least("0.9", "1.16"));
    }
}
