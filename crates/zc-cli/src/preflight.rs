//! Deployment preflight. Fails unless EVERY zero-cost gate passes. Neither provider exposes an
//! API for free-plan / free-quota-only state, so this checks operator-recorded evidence plus,
//! with `--online`, that the official pricing pages still state the assumptions relied on,
//! and the live cost guard.

use crate::cost_guard::{Env, run_cost_guard};
use crate::http::{Http, Request};
use regex::Regex;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::LazyLock;
use std::time::Duration;
use zc_core::policy::{
    check_alibaba_account, check_alibaba_model_evidence, check_modal_evidence,
    check_tencent_evidence, validate_policy,
};

#[derive(Debug, Clone)]
pub struct Check {
    pub name: String,
    pub ok: bool,
    pub detail: String,
}

#[derive(Debug, Clone)]
pub struct Report {
    pub ok: bool,
    pub checks: Vec<Check>,
}

impl Report {
    pub fn failed(&self) -> Vec<&Check> {
        self.checks.iter().filter(|c| !c.ok).collect()
    }
    #[cfg(test)]
    pub fn check(&self, prefix: &str) -> Option<&Check> {
        self.checks.iter().find(|c| c.name.starts_with(prefix))
    }
}

static SCRIPT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<script.*?</script>").unwrap());
static STYLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<style.*?</style>").unwrap());
static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").unwrap());
static WS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").unwrap());

pub fn html_to_text(html: &str) -> String {
    let t = SCRIPT.replace_all(html, " ");
    let t = STYLE.replace_all(&t, " ");
    let t = TAG.replace_all(&t, " ");
    let t = t.replace("&nbsp;", " ").replace("&amp;", "&");
    WS.replace_all(&t, " ").into_owned()
}

pub fn check_pricing_pages(watch: &Value, http: &dyn Http) -> Vec<String> {
    let mut problems = Vec::new();
    for page in watch
        .get("pages")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let url = page.get("url").and_then(Value::as_str).unwrap_or("");
        let text = match http.send(
            Request::get(url)
                .header("user-agent", "zero-cost-preflight/1.0")
                .timeout(Duration::from_secs(20)),
        ) {
            Ok(r) if (200..300).contains(&r.status) => html_to_text(&r.body),
            Ok(r) => {
                problems.push(format!("{url}: HTTP {}", r.status));
                continue;
            }
            Err(e) => {
                problems.push(format!("{url}: fetch failed ({e})"));
                continue;
            }
        };
        let phrases = |k: &str| {
            page.get(k)
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        };
        for p in phrases("required").iter().filter_map(Value::as_str) {
            if !text.contains(p) {
                problems.push(format!("{url}: missing \"{p}\""));
            }
        }
        for p in phrases("forbidden").iter().filter_map(Value::as_str) {
            if text.contains(p) {
                problems.push(format!("{url}: contains \"{p}\""));
            }
        }
    }
    problems
}

fn read_json(p: &Path) -> Result<Value, String> {
    let s = std::fs::read_to_string(p).map_err(|e| format!("{}: {e}", p.display()))?;
    serde_json::from_str(&s).map_err(|e| format!("{}: {e}", p.display()))
}

pub struct Options<'a> {
    pub root: &'a Path,
    pub evidence_path: Option<&'a Path>,
    pub online: bool,
    pub now: i64,
    pub env: &'a Env,
    pub http: &'a dyn Http,
}

pub fn run_preflight(o: &Options) -> Result<Report, String> {
    let mut checks = Vec::new();
    let mut add = |name: &str, ok: bool, detail: String| {
        checks.push(Check {
            name: name.into(),
            ok,
            detail,
        })
    };

    let policy = read_json(&o.root.join("config/policy.json"))?;
    let pv = validate_policy(&policy);
    add(
        "policy is zero-cost and deny-by-default",
        pv.ok,
        pv.errors.join("; "),
    );

    let registry = read_json(&o.root.join("config/model-registry.json"))?;
    let mut reg_errors = Vec::new();
    for m in registry
        .get("models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        for r in m
            .get("routes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let provider = r.get("provider").and_then(Value::as_str).unwrap_or("");
            let upstream = r.get("upstream").and_then(Value::as_str).unwrap_or("");
            let allowed = policy
                .pointer(&format!("/providers/{provider}/allowed_models"))
                .and_then(Value::as_array);
            if !allowed.is_some_and(|a| a.iter().any(|x| x.as_str() == Some(upstream))) {
                let id = m.get("id").and_then(Value::as_str).unwrap_or("?");
                reg_errors.push(format!(
                    "{id} -> {provider}:{upstream} not in allowed_models"
                ));
            }
        }
    }
    add(
        "model registry routes are allowlisted",
        reg_errors.is_empty(),
        reg_errors.join("; "),
    );

    let eo = read_json(&o.root.join("edgeone.json"))?;
    let mut eo_errors = Vec::new();
    if eo
        .get("agents")
        .is_some_and(|a| !a.is_null() && a != &Value::Bool(false))
    {
        eo_errors.push(
            "agents must not be configured (Agents/Sandbox consume separate quota)".to_owned(),
        );
    }
    // Makers builder (2026-11-28): cloudFunctions.nodejs.maxDuration is deprecated -> cloudFunctions.maxDuration.
    for (k, ptr) in [
        ("cloudFunctions.maxDuration", "/cloudFunctions/maxDuration"),
        (
            "cloudFunctions.nodejs.maxDuration",
            "/cloudFunctions/nodejs/maxDuration",
        ),
    ] {
        if let Some(md) = eo.pointer(ptr)
            && !md.as_f64().is_some_and(|d| (10.0..=120.0).contains(&d))
        {
            eo_errors.push(format!("{k} must be 10-120"));
        }
    }
    add(
        "edgeone.json stays within Free plan features",
        eo_errors.is_empty(),
        eo_errors.join("; "),
    );

    let default_ep = o.root.join("config/provider-evidence.json");
    let ep = o.evidence_path.unwrap_or(&default_ep);
    let evidence = match read_json(ep) {
        Ok(e) => {
            let v1 = e.get("schema_version").and_then(Value::as_f64) == Some(1.0);
            add(
                "provider evidence file present",
                v1,
                if v1 {
                    String::new()
                } else {
                    "schema_version must be 1".into()
                },
            );
            e
        }
        Err(_) => {
            let shown = ep.strip_prefix(o.root).unwrap_or(ep).display().to_string();
            add(
                "provider evidence file present",
                false,
                format!(
                    "{shown} not found (copy config/provider-evidence.example.json; see docs/REGISTRATION.md)"
                ),
            );
            Value::Null
        }
    };

    let t = check_tencent_evidence(evidence.get("tencent"), o.now, &policy);
    add(
        "Tencent Makers: Free plan, no auto-renew, no card or a capped card only, fresh attestation",
        t.is_none(),
        t.unwrap_or("").into(),
    );

    // Modal is admitted at runtime only with MODAL_LIVE=1 and passing evidence. Without evidence
    // the route simply stays closed, so only present-but-failing evidence blocks the deploy.
    if evidence.get("modal").is_some() {
        let m = check_modal_evidence(evidence.get("modal"), o.now, &policy);
        add(
            "Modal: Starter plan, workspace budget <= credit, spend limit 0, capped card, fresh attestation",
            m.is_none(),
            m.unwrap_or("").into(),
        );
    } else {
        add(
            "Modal GPU route closed (no `modal` evidence)",
            true,
            String::new(),
        );
    }

    if policy.pointer("/providers/alibaba/enabled") == Some(&Value::Bool(true)) {
        let a = check_alibaba_account(evidence.get("alibaba"), o.now);
        add(
            "Alibaba account: dedicated, no arrears, Singapore, fresh attestation",
            a.is_none(),
            a.unwrap_or("").into(),
        );
        for model in policy
            .pointer("/providers/alibaba/allowed_models")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            let m = if a.is_some() {
                Some("account_check_failed")
            } else {
                let acct = &evidence["alibaba"];
                let me = acct["models"].as_array().and_then(|ms| {
                    ms.iter()
                        .find(|x| x.get("model").and_then(Value::as_str) == Some(model))
                });
                check_alibaba_model_evidence(me, acct, o.now)
            };
            add(
                &format!(
                    "Alibaba model {model}: Free Quota Only effective, unexpired, custom-scoped key"
                ),
                m.is_none(),
                m.unwrap_or("").into(),
            );
        }
    } else {
        add(
            "Alibaba fallback disabled (no evidence required)",
            true,
            String::new(),
        );
    }

    const PRICING: &str = "official pricing pages still match zero-cost assumptions";
    if o.online {
        let watch = read_json(&o.root.join("config/pricing-watch.json"))?;
        let problems = check_pricing_pages(&watch, o.http);
        add(PRICING, problems.is_empty(), problems.join("; "));
    } else {
        add(PRICING, false, "not checked: run with --online".into());
    }

    // Live zero-spend check. Mandatory once a card is bound (Tencent cannot then guarantee 0 by itself).
    const GUARD: &str = "cost guard: free plan only, auto-renew off, month-to-date spend 0";
    let card_bound = evidence.pointer("/tencent/payment_method_bound") == Some(&Value::Bool(true));
    let have_auditor = ["ZC_AUDITOR_SECRET_ID", "ZC_AUDITOR_SECRET_KEY"]
        .iter()
        .all(|k| o.env.get(*k).is_some_and(|v| !v.is_empty()));
    if card_bound || have_auditor {
        if !o.online {
            add(GUARD, false, "not checked: run with --online".into());
        } else {
            let g = run_cost_guard(o.http, o.env, o.now);
            add(GUARD, g.ok, g.problems.join("; "));
        }
    }

    Ok(Report {
        ok: checks.iter().all(|c| c.ok),
        checks,
    })
}

/// hashicorp/external data source protocol: a flat JSON object of strings.
pub fn terraform_output(r: &Report) -> Value {
    json!({ "ok": r.ok.to_string(), "failed": r.failed().iter().map(|c| c.name.as_str()).collect::<Vec<_>>().join(" | ") })
}

pub fn print_report(r: &Report) {
    for c in &r.checks {
        println!("{}  {}", if c.ok { "PASS" } else { "FAIL" }, c.name);
        if !c.detail.is_empty() {
            println!("      {}", c.detail);
        }
    }
    println!(
        "{}",
        if r.ok {
            "\nPreflight passed."
        } else {
            "\nPreflight FAILED: deployment blocked (fail closed)."
        }
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::fake::{Fake, ok};
    use std::path::PathBuf;
    use zc_core::testkit::{iso, now, valid_evidence_at};
    use zc_core::time::HOUR;

    fn root() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
    }
    fn tmp_evidence(name: &str, e: &Value) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("zc-pf-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("e.json");
        std::fs::write(&p, e.to_string()).unwrap();
        p
    }
    const PAGES: &str = "<p>Features pause when quotas are exhausted</p> 500,000 tokens/month 3 million /month 1 million /month 1 GB <b>AllocationQuota.FreeTierOnly</b> 90 days";

    fn run(ep: &Path, online: bool, env: &Env, http: &dyn Http) -> Report {
        let r = root();
        run_preflight(&Options {
            root: &r,
            evidence_path: Some(ep),
            online,
            now: now(),
            env,
            http,
        })
        .unwrap()
    }

    #[test]
    fn fails_without_evidence() {
        let http = Fake::new(|_| ok(200, PAGES));
        let r = run(
            Path::new("/nonexistent/evidence.json"),
            true,
            &Env::new(),
            &http,
        );
        assert!(!r.ok);
        assert!(!r.check("provider evidence").unwrap().ok);
        let tf = terraform_output(&r);
        assert_eq!(tf["ok"], "false");
        assert!(tf["failed"].as_str().unwrap().contains("provider evidence"));
    }

    #[test]
    fn passes_with_fresh_evidence_and_matching_pages_but_never_offline() {
        let ep = tmp_evidence("pass", &valid_evidence_at(now()));
        let http = Fake::new(|_| ok(200, PAGES));
        let r = run(&ep, true, &Env::new(), &http);
        assert!(r.ok, "{:?}", r.failed());
        assert!(!run(&ep, false, &Env::new(), &http).ok);
    }

    #[test]
    fn card_bound_makes_the_cost_guard_mandatory_and_spend_blocks() {
        let mut e = valid_evidence_at(now());
        e["tencent"]["payment_method_bound"] = json!(true);
        e["tencent"]["payment_card"] = json!({ "type": "virtual", "spend_limit_usd": 2, "auto_top_up": false, "verified_at": iso(now() - HOUR) });
        e["tencent"]["auto_payment"] = json!(false);
        let ep = tmp_evidence("card", &e);
        let pages = Fake::new(|_| ok(200, PAGES));
        let offline = run(&ep, false, &Env::new(), &pages);
        assert!(
            offline
                .checks
                .iter()
                .any(|c| c.name.starts_with("cost guard") && !c.ok)
        );
        assert!(
            !run(&ep, true, &Env::new(), &pages).ok,
            "no auditor credentials"
        );
        let spend = Fake::new(|r| match r.headers.get("x-tc-action").map(String::as_str) {
            None => ok(200, PAGES),
            Some("DescribePlans") => ok(
                200,
                r#"{"Response":{"Plans":[{"PlanId":"e1","PlanType":"plan-free","AutoRenewal":false}]}}"#,
            ),
            Some("DescribeZones") => ok(
                200,
                r#"{"Response":{"Zones":[{"ZoneId":"z","Resources":[{"PlanId":"e1"}]}]}}"#,
            ),
            Some(_) => ok(
                200,
                r#"{"Response":{"Ready":1,"SummaryTotal":{"RealTotalCost":"0.37"}}}"#,
            ),
        });
        let env: Env = [
            ("ZC_AUDITOR_SECRET_ID", "IKIDx"),
            ("ZC_AUDITOR_SECRET_KEY", "k"),
        ]
        .iter()
        .map(|(a, b)| ((*a).into(), (*b).into()))
        .collect();
        let blocked = run(&ep, true, &env, &spend);
        assert!(!blocked.ok);
        assert!(blocked.check("cost guard").unwrap().detail.contains("0.37"));
    }

    #[test]
    fn pricing_drift_is_detected() {
        let watch = json!({ "pages": [{ "url": "https://a", "required": ["Features pause when quotas are exhausted"], "forbidden": ["overage"] }] });
        assert_eq!(
            check_pricing_pages(&watch, &Fake::new(|_| ok(200, "Overage billed hourly"))).len(),
            1
        );
        assert_eq!(
            check_pricing_pages(
                &watch,
                &Fake::new(|_| ok(200, "Features pause when quotas are exhausted; overage"))
            )
            .len(),
            1
        );
        assert_eq!(
            check_pricing_pages(&watch, &Fake::new(|_| ok(500, "x"))).len(),
            1
        );
        assert_eq!(
            check_pricing_pages(&watch, &Fake::new(|_| Err("offline".into()))).len(),
            1
        );
        assert!(
            check_pricing_pages(
                &watch,
                &Fake::new(|_| ok(200, "<b>Features</b> pause when quotas are exhausted"))
            )
            .is_empty()
        );
    }

    #[test]
    fn html_to_text_collapses_markup() {
        assert_eq!(
            html_to_text("<div>Features <b>pause</b>\n when</div>").trim(),
            "Features pause when"
        );
        assert_eq!(
            html_to_text("a<script>var x='<b>';</script>b<STYLE>.c{}</STYLE>&amp;&nbsp;c").trim(),
            "a b & c"
        );
    }
}
