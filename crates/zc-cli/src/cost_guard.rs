//! Zero-spend cost guard (READ-ONLY, auditor CAM key) and the emergency stop (deployer key).
//!
//! PASS only if ALL of these hold right now:
//!   1. Every EdgeOne/Makers plan on the account is `plan-free` with AutoRenewal = false.
//!   2. Every zone is bound only to such a plan.
//!   3. Month-to-date bill (all products) is exactly 0.
//!
//! Any API error, missing data, or unready bill => FAIL (unknown billing = deny).

use crate::http::Http;
use crate::tencent::{Api, Cred, call};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use zc_core::time::{DAY, civil_from_days, days_in_month};

/// Makers only answers in ap-singapore for overseas zones (others: UnsupportedRegion; verified 2026-11-28).
pub const MAKERS_API: Api<'static> = Api {
    service: "makers",
    version: "2026-11-13",
    region: Some("ap-singapore"),
};
const TEO_API: Api<'static> = Api {
    service: "teo",
    version: "2022-09-01",
    region: None,
};
const BILLING_API: Api<'static> = Api {
    service: "billing",
    version: "2018-07-09",
    region: None,
};
pub const DEFAULT_PROJECT_NAME: &str = "zero-cost-serverless-llm";

#[derive(Debug, Clone, PartialEq)]
pub struct Verdict {
    pub ok: bool,
    pub problems: Vec<String>,
}

impl Verdict {
    fn from(problems: Vec<String>) -> Self {
        Self {
            ok: problems.is_empty(),
            problems,
        }
    }
    pub fn to_json(&self) -> Value {
        json!({ "ok": self.ok, "problems": self.problems })
    }
}

pub type Env = BTreeMap<String, String>;

fn env_get<'a>(env: &'a Env, k: &str) -> &'a str {
    env.get(k).map(String::as_str).unwrap_or("")
}

pub fn month_range(now: i64) -> Value {
    let (y, m, _) = civil_from_days(now.div_euclid(DAY));
    let last = days_in_month(y, m);
    json!({ "BeginTime": format!("{y:04}-{m:02}-01 00:00:00"), "EndTime": format!("{y:04}-{m:02}-{last:02} 23:59:59") })
}

/// `Number(v)` for a bill amount: numbers and numeric strings; anything else is unreadable.
fn to_cost(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) if s.trim().is_empty() => Some(0.0),
        Value::String(s) => s.trim().parse().ok(),
        Value::Null => None,
        _ => None,
    }
    .filter(|f: &f64| f.is_finite())
}

fn id_str(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// Pure evaluation of the API results (unit-tested).
pub fn evaluate(plans: Option<&Value>, zones: Option<&Value>, bill: Option<&Value>) -> Verdict {
    let mut problems = Vec::new();
    let plans = plans.and_then(Value::as_array).cloned().unwrap_or_default();
    if plans.is_empty() {
        problems.push("no plans returned (cannot prove Free plan)".into());
    }
    let pid = |p: &Value| id_str(p.get("PlanId")).unwrap_or_else(|| "undefined".into());
    for p in &plans {
        let ty = p.get("PlanType").and_then(Value::as_str);
        if ty != Some("plan-free") {
            problems.push(format!(
                "plan {} is {}, not plan-free",
                pid(p),
                ty.unwrap_or("undefined")
            ));
        }
        if p.get("AutoRenewal") != Some(&Value::Bool(false)) {
            problems.push(format!("plan {} auto-renewal is not off", pid(p)));
        }
    }
    let free: HashSet<String> = plans
        .iter()
        .filter(|p| p.get("PlanType").and_then(Value::as_str) == Some("plan-free"))
        .filter_map(|p| id_str(p.get("PlanId")))
        .collect();
    for z in zones.and_then(Value::as_array).into_iter().flatten() {
        let ids: Vec<String> = z
            .get("Resources")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|r| id_str(r.get("PlanId")).or_else(|| id_str(r.get("Id"))))
            .collect();
        if ids.is_empty() || !ids.iter().all(|i| free.contains(i)) {
            problems.push(format!(
                "zone {} is not bound only to a free plan",
                id_str(z.get("ZoneId")).unwrap_or_else(|| "undefined".into())
            ));
        }
    }
    match bill.filter(|b| b.is_object()) {
        None => problems.push("bill unavailable".into()),
        Some(b) => {
            if b.get("Ready").and_then(Value::as_f64) != Some(1.0) {
                problems.push("month-to-date bill not ready (unknown => deny)".into());
            }
            let total = match b
                .get("SummaryTotal")
                .and_then(|t| t.get("RealTotalCost"))
                .filter(|v| !v.is_null())
            {
                Some(v) => to_cost(Some(v)),
                None => b
                    .get("SummaryOverview")
                    .and_then(Value::as_array)
                    .map_or(Some(0.0), |o| {
                        o.iter()
                            .try_fold(0.0, |s, x| to_cost(x.get("RealTotalCost")).map(|c| s + c))
                    }),
            };
            match total {
                None => problems.push("bill total unreadable".into()),
                Some(t) if t > 0.0 => problems.push(format!(
                    "month-to-date spend is {} (must be exactly 0)",
                    fmt_num(t)
                )),
                _ => {}
            }
        }
    }
    Verdict::from(problems)
}

fn fmt_num(f: f64) -> String {
    if f.fract() == 0.0 {
        format!("{}", f as i64)
    } else {
        format!("{f}")
    }
}

pub fn run_cost_guard(http: &dyn Http, env: &Env, now: i64) -> Verdict {
    let cred = Cred {
        secret_id: env_get(env, "ZC_AUDITOR_SECRET_ID"),
        secret_key: env_get(env, "ZC_AUDITOR_SECRET_KEY"),
    };
    if cred.secret_id.is_empty() || cred.secret_key.is_empty() {
        return Verdict::from(vec![
            "auditor credentials missing (ZC_AUDITOR_SECRET_ID / ZC_AUDITOR_SECRET_KEY)".into(),
        ]);
    }
    let run = || -> Result<Verdict, String> {
        let plans = call(
            http,
            cred,
            &TEO_API,
            "DescribePlans",
            &json!({ "Limit": 100 }),
            now,
        )?;
        let zones = call(
            http,
            cred,
            &TEO_API,
            "DescribeZones",
            &json!({ "Limit": 100 }),
            now,
        )?;
        let bill = call(
            http,
            cred,
            &BILLING_API,
            "DescribeBillSummaryByProduct",
            &month_range(now),
            now,
        )?;
        Ok(evaluate(
            plans.get("Plans"),
            zones.get("Zones"),
            Some(&bill),
        ))
    };
    run().unwrap_or_else(|e| {
        Verdict::from(vec![format!("API error (unknown billing => deny): {e}")])
    })
}

/// Delete the gateway's Makers project(s) by exact name. Stops all consumption; reversible via Terraform.
pub fn emergency_stop(http: &dyn Http, env: &Env, now: i64) -> Result<Vec<String>, String> {
    let cred = Cred {
        secret_id: env_get(env, "ZC_DEPLOYER_SECRET_ID"),
        secret_key: env_get(env, "ZC_DEPLOYER_SECRET_KEY"),
    };
    let zone = env_get(env, "ZC_MAKERS_ZONE_ID");
    let name = Some(env_get(env, "ZC_PROJECT_NAME"))
        .filter(|n| !n.is_empty())
        .unwrap_or(DEFAULT_PROJECT_NAME);
    if cred.secret_id.is_empty() || cred.secret_key.is_empty() || zone.is_empty() {
        return Err("emergency stop needs ZC_DEPLOYER_SECRET_ID/KEY and ZC_MAKERS_ZONE_ID".into());
    }
    let r = call(
        http,
        cred,
        &MAKERS_API,
        "DescribeProjects",
        &json!({ "ZoneId": zone, "Limit": 100 }),
        now,
    )?;
    let targets: Vec<String> = r
        .get("Projects")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|p| p.get("Name").and_then(Value::as_str) == Some(name))
        .filter_map(|p| id_str(p.get("ProjectId")))
        .collect();
    for id in &targets {
        call(
            http,
            cred,
            &MAKERS_API,
            "DeleteProject",
            &json!({ "ZoneId": zone, "ProjectId": id }),
            now,
        )?;
    }
    Ok(targets)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::fake::{Fake, ok};

    fn free() -> Value {
        json!({ "PlanId": "edgeone-1", "PlanType": "plan-free", "AutoRenewal": false })
    }
    fn zone() -> Value {
        json!({ "ZoneId": "zone-1", "Resources": [{ "PlanId": "edgeone-1" }] })
    }
    fn bill0() -> Value {
        json!({ "Ready": 1, "SummaryTotal": { "RealTotalCost": "0.00" } })
    }
    fn eval(plans: Value, zones: Value, bill: Value) -> Verdict {
        evaluate(
            Some(&plans),
            Some(&zones),
            if bill.is_null() { None } else { Some(&bill) },
        )
    }
    fn env(pairs: &[(&str, &str)]) -> Env {
        pairs
            .iter()
            .map(|(k, v)| ((*k).into(), (*v).into()))
            .collect()
    }
    const NOW: i64 = 1_795_824_000_000; // 2026-11-28T00:00:00Z

    #[test]
    fn passes_only_on_free_plan_no_renewal_zero_spend() {
        assert_eq!(
            eval(json!([free()]), json!([zone()]), bill0()),
            Verdict {
                ok: true,
                problems: vec![]
            }
        );
        let mut renew_unknown = free();
        renew_unknown.as_object_mut().unwrap().remove("AutoRenewal");
        let fails = [
            (
                "paid plan",
                eval(
                    json!([free(), { "PlanId": "p2", "PlanType": "plan-personal", "AutoRenewal": false }]),
                    json!([zone()]),
                    bill0(),
                ),
            ),
            (
                "auto-renew on",
                eval(
                    json!([{ "PlanId": "edgeone-1", "PlanType": "plan-free", "AutoRenewal": true }]),
                    json!([zone()]),
                    bill0(),
                ),
            ),
            (
                "auto-renew unknown",
                eval(json!([renew_unknown]), json!([zone()]), bill0()),
            ),
            ("no plans", eval(json!([]), json!([zone()]), bill0())),
            (
                "zone on another plan",
                eval(
                    json!([free()]),
                    json!([{ "ZoneId": "z", "Resources": [{ "PlanId": "other" }] }]),
                    bill0(),
                ),
            ),
            (
                "spend 0.01",
                eval(
                    json!([free()]),
                    json!([zone()]),
                    json!({ "Ready": 1, "SummaryTotal": { "RealTotalCost": "0.01" } }),
                ),
            ),
            (
                "spend via overview",
                eval(
                    json!([free()]),
                    json!([zone()]),
                    json!({ "Ready": 1, "SummaryOverview": [{ "RealTotalCost": "0" }, { "RealTotalCost": "3.2" }] }),
                ),
            ),
            (
                "bill not ready",
                eval(
                    json!([free()]),
                    json!([zone()]),
                    json!({ "Ready": 0, "SummaryTotal": { "RealTotalCost": "0" } }),
                ),
            ),
            (
                "bill unreadable",
                eval(
                    json!([free()]),
                    json!([zone()]),
                    json!({ "Ready": 1, "SummaryTotal": { "RealTotalCost": "n/a" } }),
                ),
            ),
            (
                "bill missing",
                eval(json!([free()]), json!([zone()]), Value::Null),
            ),
        ];
        for (name, v) in fails {
            assert!(!v.ok, "{name}");
        }
        let spend = eval(
            json!([free()]),
            json!([zone()]),
            json!({ "Ready": 1, "SummaryTotal": { "RealTotalCost": "0.37" } }),
        );
        assert_eq!(
            spend.problems,
            vec!["month-to-date spend is 0.37 (must be exactly 0)"]
        );
    }

    #[test]
    fn month_range_covers_the_utc_month() {
        assert_eq!(
            month_range(NOW),
            json!({ "BeginTime": "2026-11-01 00:00:00", "EndTime": "2026-11-30 23:59:59" })
        );
    }

    #[test]
    fn missing_credentials_fail_without_network() {
        let http = Fake::new(|_| panic!("no network expected"));
        let v = run_cost_guard(&http, &Env::new(), NOW);
        assert!(!v.ok);
    }

    #[test]
    fn api_error_fails_closed() {
        let http = Fake::new(|_| {
            ok(
                200,
                r#"{"Response":{"Error":{"Code":"AuthFailure.UnauthorizedOperation"}}}"#,
            )
        });
        let v = run_cost_guard(
            &http,
            &env(&[
                ("ZC_AUDITOR_SECRET_ID", "IKIDx"),
                ("ZC_AUDITOR_SECRET_KEY", "k"),
            ]),
            NOW,
        );
        assert!(!v.ok);
        assert!(
            v.problems[0].contains("unknown billing => deny"),
            "{:?}",
            v.problems
        );
        let http = Fake::new(|_| Err("dns".into()));
        assert!(
            !run_cost_guard(
                &http,
                &env(&[
                    ("ZC_AUDITOR_SECRET_ID", "IKIDx"),
                    ("ZC_AUDITOR_SECRET_KEY", "k")
                ]),
                NOW
            )
            .ok
        );
    }

    #[test]
    fn live_shaped_responses_hit_the_right_apis_and_pass() {
        let http = Fake::new(|r| {
            let a = r.headers["x-tc-action"].as_str();
            let body = match a {
                "DescribePlans" => json!({ "Response": { "Plans": [free()] } }),
                "DescribeZones" => json!({ "Response": { "Zones": [zone()] } }),
                _ => json!({ "Response": bill0() }),
            };
            ok(200, body.to_string())
        });
        let v = run_cost_guard(
            &http,
            &env(&[
                ("ZC_AUDITOR_SECRET_ID", "IKIDx"),
                ("ZC_AUDITOR_SECRET_KEY", "k"),
            ]),
            NOW,
        );
        assert!(v.ok, "{:?}", v.problems);
        let mut seen: Vec<String> = http
            .seen
            .borrow()
            .iter()
            .map(|r| format!("{}:{}", r.headers["host"], r.headers["x-tc-action"]))
            .collect();
        seen.sort();
        assert_eq!(
            seen,
            vec![
                "billing.tencentcloudapi.com:DescribeBillSummaryByProduct",
                "teo.tencentcloudapi.com:DescribePlans",
                "teo.tencentcloudapi.com:DescribeZones",
            ]
        );
    }

    #[test]
    fn emergency_stop_deletes_only_the_named_project_in_ap_singapore() {
        let http = Fake::new(|r| {
            if r.headers["x-tc-action"] == "DescribeProjects" {
                ok(
                    200,
                    r#"{"Response":{"Projects":[{"ProjectId":"p-1","Name":"zero-cost-serverless-llm"},{"ProjectId":"p-2","Name":"something-else"}]}}"#,
                )
            } else {
                ok(200, r#"{"Response":{}}"#)
            }
        });
        let ids = emergency_stop(
            &http,
            &env(&[
                ("ZC_DEPLOYER_SECRET_ID", "IKIDx"),
                ("ZC_DEPLOYER_SECRET_KEY", "k"),
                ("ZC_MAKERS_ZONE_ID", "zone-1"),
            ]),
            NOW,
        )
        .unwrap();
        assert_eq!(ids, vec!["p-1"]);
        let seen = http.seen.borrow();
        assert_eq!(
            seen.iter()
                .map(|r| r.headers["x-tc-action"].as_str())
                .collect::<Vec<_>>(),
            vec!["DescribeProjects", "DeleteProject"]
        );
        assert!(
            seen.iter()
                .all(|r| r.headers["x-tc-region"] == "ap-singapore"
                    && r.headers["host"] == "makers.tencentcloudapi.com"
                    && r.headers["x-tc-version"] == "2026-11-13")
        );
        assert_eq!(
            serde_json::from_str::<Value>(seen[1].body.as_deref().unwrap()).unwrap(),
            json!({ "ZoneId": "zone-1", "ProjectId": "p-1" })
        );
    }

    #[test]
    fn emergency_stop_refuses_without_zone() {
        let http = Fake::new(|_| panic!("no network expected"));
        let e = emergency_stop(
            &http,
            &env(&[
                ("ZC_DEPLOYER_SECRET_ID", "x"),
                ("ZC_DEPLOYER_SECRET_KEY", "y"),
            ]),
            NOW,
        )
        .unwrap_err();
        assert!(e.contains("ZC_MAKERS_ZONE_ID"));
    }
}
