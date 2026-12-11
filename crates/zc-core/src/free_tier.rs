//! The Tencent EdgeOne Makers free edition, as published on the official limits page, is the
//! policy: every metered resource must stay under `limit × budget_safety_ratio`.
//!
//! - Monthly resources are counted per billing cycle. A cycle starts on `cycle_anchor_day` at
//!   `cycle_anchor_hour_utc` (clamped to the last day of short months), because the official
//!   page says cycles reset "starting from the date you activate the Makers service".
//! - When any resource reaches its cap the gateway pauses itself (a flag in the ledger). Only an
//!   explicit renewal check clears the flag, and only once a new cycle has started and every
//!   resource reads below its cap again.
//!
//! Pure functions only; the ledger I/O stays in `src/free-tier.ts`.

use crate::budget::ledger_number;
use crate::json::{at, int, num, str_of};
use crate::time::{DAY, HOUR, civil_from_days, days_from_civil, days_in_month, parse_ms, to_iso};
use serde_json::{Map, Value, json};

/// Official source of the limits (read 2026-12-04).
pub const SOURCE: &str = "https://pages.edgeone.ai/document/limits-and-quotas";

/// `(resource, official free limit, period, unit)`. The policy may set a lower limit, never a
/// higher one.
pub const OFFICIAL: [(&str, i64, &str, &str); 5] = [
    ("model_tokens", 500_000, "monthly", "tokens"),
    ("edge_executions", 3_000_000, "monthly", "executions"),
    ("cloud_executions", 1_000_000, "monthly", "executions"),
    ("kv_bytes", 1 << 30, "none", "bytes"),
    ("blob_bytes", 1 << 30, "none", "bytes"),
];

/// Ledger key of the pause flag.
pub const FLAG_KEY: &str = "disabled/free-tier";
/// Ledger key used before the monthly policy (one lifetime counter).
pub const LEGACY_TOKENS_KEY: &str = "budget/tencent/lifetime";
/// Marker written once the legacy counter has been carried into the current cycle.
pub const LEGACY_MIGRATED_KEY: &str = "budget/tencent/lifetime-migrated";

fn official(resource: &str) -> Option<(i64, &'static str, &'static str)> {
    OFFICIAL
        .iter()
        .find(|(r, ..)| *r == resource)
        .map(|(_, l, p, u)| (*l, *p, *u))
}

fn anchor(policy: &Value) -> (i64, i64) {
    let day = int(at(policy, &["free_tier", "cycle_anchor_day"]))
        .filter(|d| (1..=31).contains(d))
        .unwrap_or(1);
    let hour = int(at(policy, &["free_tier", "cycle_anchor_hour_utc"]))
        .filter(|h| (0..=23).contains(h))
        .unwrap_or(0);
    (day, hour)
}

fn start_in(y: i64, m: i64, day: i64, hour: i64) -> i64 {
    days_from_civil(y, m, day.min(days_in_month(y, m))) * DAY + hour * HOUR
}

fn shift(y: i64, m: i64, by: i64) -> (i64, i64) {
    let idx = y * 12 + (m - 1) + by;
    (idx.div_euclid(12), idx.rem_euclid(12) + 1)
}

/// Start (Unix ms) of the billing cycle that contains `now`.
pub fn cycle_start(policy: &Value, now: i64) -> i64 {
    let (day, hour) = anchor(policy);
    let (y, m, _) = civil_from_days(now.div_euclid(DAY));
    let s = start_in(y, m, day, hour);
    if now >= s {
        s
    } else {
        let (py, pm) = shift(y, m, -1);
        start_in(py, pm, day, hour)
    }
}

/// Start (Unix ms) of the cycle after the one that contains `now`.
pub fn next_cycle_start(policy: &Value, now: i64) -> i64 {
    let (day, hour) = anchor(policy);
    let (y, m, _) = civil_from_days(cycle_start(policy, now).div_euclid(DAY));
    let (ny, nm) = shift(y, m, 1);
    start_in(ny, nm, day, hour)
}

pub fn limit(policy: &Value, resource: &str) -> i64 {
    int(at(policy, &["free_tier", "resources", resource, "limit"])).unwrap_or(0)
}

pub fn period(policy: &Value, resource: &str) -> &'static str {
    match str_of(at(policy, &["free_tier", "resources", resource, "period"])) {
        Some("monthly") => "monthly",
        _ => "none",
    }
}

/// Hard stop: `limit × budget_safety_ratio`, rounded down.
pub fn cap(policy: &Value, resource: &str) -> i64 {
    let ratio = num(at(policy, &["billing", "budget_safety_ratio"])).unwrap_or(0.0);
    (limit(policy, resource) as f64 * ratio).floor() as i64
}

/// Ledger key: per cycle for monthly resources, one key for caps.
pub fn key(policy: &Value, resource: &str, now: i64) -> String {
    if period(policy, resource) == "monthly" {
        let start = to_iso(cycle_start(policy, now));
        format!("budget/tencent/{resource}/{}", &start[..10])
    } else {
        format!("budget/tencent/{resource}/current")
    }
}

/// Is the resource used up? Model tokens count as used up once less than one full reply
/// (`limits.max_output_tokens`) is left, because a reservation always books that much.
pub fn exhausted(policy: &Value, resource: &str, used: f64) -> bool {
    let cap = cap(policy, resource) as f64;
    if cap <= 0.0 {
        return true;
    }
    if resource == "model_tokens" {
        let reply = num(at(policy, &["limits", "max_output_tokens"])).unwrap_or(0.0);
        cap - used < reply.max(1.0)
    } else {
        used >= cap
    }
}

/// Add one to a counter. `None` = the ledger value is unreadable (deny).
pub fn count(policy: &Value, resource: &str, raw: &Value) -> Option<(f64, bool)> {
    let used = ledger_number(raw).filter(|u| *u >= 0.0)?;
    let new = used + 1.0;
    Some((new, exhausted(policy, resource, new)))
}

/// The pause flag stored in the ledger when `resource` runs out.
pub fn pause_flag(policy: &Value, resource: &str, now: i64) -> Value {
    json!({
        "reason": "free_tier_cap_reached",
        "resource": resource,
        "since": to_iso(now),
        "cycle_start": to_iso(cycle_start(policy, now)),
        "next_reset": to_iso(next_cycle_start(policy, now)),
    })
}

fn readings(used: &Value, resource: &str) -> Option<f64> {
    ledger_number(used.get(resource).unwrap_or(&Value::Null)).filter(|u| *u >= 0.0)
}

/// Decide whether a paused gateway may resume. `used` maps each resource to its raw ledger
/// value in the CURRENT cycle. Never clears the flag on its own; the caller does, on `renewed`.
pub fn renewal(policy: &Value, flag: &Value, used: &Value, now: i64) -> Value {
    let cur = cycle_start(policy, now);
    let next = next_cycle_start(policy, now);
    let base = |renewed: bool, paused: bool, reason: String| {
        json!({
            "renewed": renewed,
            "paused": paused,
            "reason": reason,
            "cycle_start": to_iso(cur),
            "next_reset": to_iso(next),
        })
    };
    if flag.is_null() || flag == &Value::Bool(false) {
        return base(false, false, "not_paused".into());
    }
    let Some(paused_cycle) = str_of(at(flag, &["cycle_start"])).and_then(parse_ms) else {
        return base(false, true, "flag_unreadable".into());
    };
    if cur <= paused_cycle {
        return base(false, true, "cycle_not_renewed".into());
    }
    for (r, ..) in OFFICIAL {
        match readings(used, r) {
            None => return base(false, true, "ledger_unavailable".into()),
            Some(u) if exhausted(policy, r, u) => {
                return base(false, true, format!("still_over_cap:{r}"));
            }
            Some(_) => {}
        }
    }
    base(true, false, "renewed".into())
}

/// Everything the usage page shows. `used` maps resource → raw ledger value (current cycle).
pub fn usage_report(policy: &Value, used: &Value, flag: &Value, now: i64) -> Value {
    let mut resources = Map::new();
    for (r, official_limit, _, unit) in OFFICIAL {
        let reading = readings(used, r);
        let cap = cap(policy, r);
        resources.insert(
            r.into(),
            json!({
                "used": reading,
                "cap": cap,
                "limit": limit(policy, r),
                "official_limit": official_limit,
                "remaining": reading.map(|u| (cap as f64 - u).max(0.0)),
                "unit": unit,
                "period": period(policy, r),
                "exhausted": reading.is_none_or(|u| exhausted(policy, r, u)),
            }),
        );
    }
    let paused = if flag.is_null() || flag == &Value::Bool(false) {
        Value::Null
    } else {
        flag.clone()
    };
    json!({
        "policy_source": SOURCE,
        "safety_ratio": num(at(policy, &["billing", "budget_safety_ratio"])),
        "cycle": {
            "start": to_iso(cycle_start(policy, now)),
            "next_reset": to_iso(next_cycle_start(policy, now)),
        },
        "paused": paused,
        "resources": resources,
    })
}

/// Static validation of `policy.free_tier`, appended to `validate_policy`.
pub fn validate(policy: &Value, err: &mut dyn FnMut(String)) {
    let Some(ft) = at(policy, &["free_tier"]).filter(|v| v.is_object()) else {
        err("free_tier is required".into());
        return;
    };
    if str_of(at(ft, &["source"])) != Some(SOURCE) {
        err(format!("free_tier.source must be {SOURCE}"));
    }
    if !int(at(ft, &["cycle_anchor_day"])).is_some_and(|d| (1..=31).contains(&d)) {
        err("free_tier.cycle_anchor_day must be an integer in [1, 31]".into());
    }
    if !int(at(ft, &["cycle_anchor_hour_utc"])).is_some_and(|h| (0..=23).contains(&h)) {
        err("free_tier.cycle_anchor_hour_utc must be an integer in [0, 23]".into());
    }
    let Some(res) = at(ft, &["resources"]).and_then(Value::as_object) else {
        err("free_tier.resources must be an object".into());
        return;
    };
    for k in res.keys() {
        if official(k).is_none() {
            err(format!("unknown free_tier resource: {k}"));
        }
    }
    for (r, official_limit, official_period, _) in OFFICIAL {
        let Some(entry) = res.get(r) else {
            err(format!("free_tier.resources.{r} is required"));
            continue;
        };
        match int(at(entry, &["limit"])) {
            Some(l) if l > 0 && l <= official_limit => {}
            _ => err(format!(
                "free_tier.resources.{r}.limit must be a positive integer <= {official_limit} (official free limit)"
            )),
        }
        if str_of(at(entry, &["period"])) != Some(official_period) {
            err(format!(
                "free_tier.resources.{r}.period must be \"{official_period}\""
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::*;

    fn at_anchor(day: i64, hour: i64) -> Value {
        let mut p = base_policy();
        p["free_tier"]["cycle_anchor_day"] = json!(day);
        p["free_tier"]["cycle_anchor_hour_utc"] = json!(hour);
        p
    }
    fn ms(s: &str) -> i64 {
        parse_ms(s).unwrap()
    }

    #[test]
    fn shipped_policy_is_valid_and_matches_the_official_limits() {
        let mut errors = vec![];
        validate(&base_policy(), &mut |e| errors.push(e));
        assert!(errors.is_empty(), "{errors:?}");
        let p = base_policy();
        assert_eq!(cap(&p, "model_tokens"), 400_000);
        assert_eq!(cap(&p, "cloud_executions"), 800_000);
        assert_eq!(cap(&p, "edge_executions"), 2_400_000);
        assert_eq!(cap(&p, "blob_bytes"), 858_993_459);
    }

    #[test]
    fn cycles_follow_the_anchor_day() {
        let p = at_anchor(1, 0);
        assert_eq!(
            to_iso(cycle_start(&p, ms("2026-12-04T10:00:00Z"))),
            "2026-12-01T00:00:00.000Z"
        );
        assert_eq!(
            to_iso(next_cycle_start(&p, ms("2026-12-04T10:00:00Z"))),
            "2027-01-01T00:00:00.000Z"
        );
        let p = at_anchor(29, 0);
        assert_eq!(
            to_iso(cycle_start(&p, ms("2026-12-04T10:00:00Z"))),
            "2026-11-29T00:00:00.000Z"
        );
        assert_eq!(
            to_iso(next_cycle_start(&p, ms("2026-12-04T10:00:00Z"))),
            "2026-12-29T00:00:00.000Z"
        );
        // February is clamped to its last day; the next cycle is back on the 29th.
        assert_eq!(
            to_iso(cycle_start(&p, ms("2027-03-01T00:00:00Z"))),
            "2027-02-28T00:00:00.000Z"
        );
        assert_eq!(
            to_iso(next_cycle_start(&p, ms("2027-02-28T05:00:00Z"))),
            "2027-03-29T00:00:00.000Z"
        );
        // Year rollover and the anchor hour.
        let p = at_anchor(31, 16);
        assert_eq!(
            to_iso(cycle_start(&p, ms("2027-01-15T00:00:00Z"))),
            "2026-12-31T16:00:00.000Z"
        );
        assert_eq!(
            to_iso(cycle_start(&p, ms("2026-12-31T15:59:59Z"))),
            "2026-11-30T16:00:00.000Z"
        );
        assert_eq!(
            to_iso(next_cycle_start(&p, ms("2026-12-31T16:00:00Z"))),
            "2027-01-31T16:00:00.000Z"
        );
    }

    #[test]
    fn keys_are_per_cycle_for_monthly_resources() {
        let p = at_anchor(29, 0);
        let now = ms("2026-12-04T10:00:00Z");
        assert_eq!(
            key(&p, "model_tokens", now),
            "budget/tencent/model_tokens/2026-11-29"
        );
        assert_eq!(
            key(&p, "blob_bytes", now),
            "budget/tencent/blob_bytes/current"
        );
    }

    #[test]
    fn exhaustion_and_counting() {
        let p = base_policy();
        assert!(!exhausted(&p, "cloud_executions", 799_999.0));
        assert!(exhausted(&p, "cloud_executions", 800_000.0));
        // Tokens: exhausted once less than one max reply (2048) is left.
        assert!(!exhausted(&p, "model_tokens", 397_952.0));
        assert!(exhausted(&p, "model_tokens", 397_953.0));
        assert_eq!(
            count(&p, "cloud_executions", &json!(799_998)),
            Some((799_999.0, false))
        );
        assert_eq!(
            count(&p, "cloud_executions", &json!(799_999)),
            Some((800_000.0, true))
        );
        assert_eq!(
            count(&p, "cloud_executions", &Value::Null),
            Some((1.0, false))
        );
        assert_eq!(count(&p, "cloud_executions", &json!("x")), None);
        assert_eq!(count(&p, "cloud_executions", &json!(-1)), None);
        let mut zero = base_policy();
        zero["billing"]["budget_safety_ratio"] = json!(0);
        assert!(exhausted(&zero, "kv_bytes", 0.0));
    }

    #[test]
    fn renewal_needs_a_new_cycle_and_readings_below_every_cap() {
        let p = at_anchor(29, 0);
        let paused_at = ms("2026-12-20T00:00:00Z");
        let flag = pause_flag(&p, "model_tokens", paused_at);
        assert_eq!(flag["cycle_start"], "2026-11-29T00:00:00.000Z");
        let zero = json!({});
        let r = renewal(&p, &flag, &zero, ms("2026-12-28T23:59:59Z"));
        assert_eq!(r["renewed"], false);
        assert_eq!(r["reason"], "cycle_not_renewed");
        assert_eq!(r["next_reset"], "2026-12-29T00:00:00.000Z");
        let after = ms("2026-12-29T00:00:00Z");
        assert_eq!(renewal(&p, &flag, &zero, after)["renewed"], true);
        let over = json!({ "cloud_executions": 800_000 });
        assert_eq!(
            renewal(&p, &flag, &over, after)["reason"],
            "still_over_cap:cloud_executions"
        );
        let bad = json!({ "model_tokens": "garbage" });
        assert_eq!(
            renewal(&p, &flag, &bad, after)["reason"],
            "ledger_unavailable"
        );
        assert_eq!(
            renewal(&p, &Value::Null, &zero, after)["reason"],
            "not_paused"
        );
        assert_eq!(
            renewal(&p, &json!({ "reason": "x" }), &zero, after)["reason"],
            "flag_unreadable"
        );
    }

    #[test]
    fn usage_report_shape() {
        let p = base_policy();
        let r = usage_report(
            &p,
            &json!({ "model_tokens": 1000, "cloud_executions": "bad" }),
            &Value::Null,
            now(),
        );
        assert_eq!(r["resources"]["model_tokens"]["remaining"], 399_000.0);
        assert_eq!(r["resources"]["model_tokens"]["exhausted"], false);
        assert_eq!(r["resources"]["cloud_executions"]["used"], Value::Null);
        assert_eq!(r["resources"]["cloud_executions"]["exhausted"], true);
        assert_eq!(r["resources"]["kv_bytes"]["used"], 0.0);
        assert_eq!(r["paused"], Value::Null);
        assert_eq!(r["policy_source"], SOURCE);
    }

    #[test]
    fn validation_rejects_limits_above_the_official_page() {
        let check = |f: &dyn Fn(&mut Value)| {
            let mut p = base_policy();
            f(&mut p);
            let mut errors = vec![];
            validate(&p, &mut |e| errors.push(e));
            errors
        };
        assert!(
            !check(&|p| p["free_tier"]["resources"]["model_tokens"]["limit"] = json!(500_001))
                .is_empty()
        );
        assert!(
            !check(&|p| p["free_tier"]["resources"]["kv_bytes"]["period"] = json!("monthly"))
                .is_empty()
        );
        assert!(
            !check(&|p| p["free_tier"]["resources"]["gpu_hours"] =
                json!({"limit": 1, "period": "none"}))
            .is_empty()
        );
        assert!(
            !check(&|p| {
                p["free_tier"]["resources"]
                    .as_object_mut()
                    .unwrap()
                    .remove("blob_bytes");
            })
            .is_empty()
        );
        assert!(!check(&|p| p["free_tier"]["cycle_anchor_day"] = json!(0)).is_empty());
        assert!(!check(&|p| p["free_tier"]["source"] = json!("https://example.com")).is_empty());
        assert!(
            !check(&|p| {
                p.as_object_mut().unwrap().remove("free_tier");
            })
            .is_empty()
        );
        assert!(
            check(&|p| p["free_tier"]["resources"]["model_tokens"]["limit"] = json!(100_000))
                .is_empty()
        );
    }
}
