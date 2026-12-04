//! Model registry lookups and route ordering (port of the pure parts of `src/router.js`).

use crate::json::{arr, at};
use crate::policy::{admit_provider, route_providers};
use serde_json::{Value, json};

pub const EXHAUSTED: &str = "ZERO_COST_CAPACITY_EXHAUSTED";
pub const BILLING_UNVERIFIED: &str = "ZERO_COST_BILLING_UNVERIFIED";

pub fn find_model<'a>(registry: &'a Value, id: &str) -> Option<&'a Value> {
    arr(at(registry, &["models"]))?
        .iter()
        .find(|m| at(m, &["id"]).and_then(Value::as_str) == Some(id))
}

/// A registry entry's routes in policy order, dropping providers that are not in the policy.
pub fn ordered_routes(policy: &Value, entry: &Value) -> Vec<Value> {
    let order = route_providers(policy);
    let idx = |r: &Value| {
        at(r, &["provider"])
            .and_then(Value::as_str)
            .and_then(|p| order.iter().position(|o| *o == p))
    };
    let mut routes: Vec<(usize, Value)> = arr(at(entry, &["routes"]))
        .into_iter()
        .flatten()
        .filter_map(|r| idx(r).map(|i| (i, r.clone())))
        .collect();
    routes.sort_by_key(|(i, _)| *i); // stable, like Array.prototype.sort
    routes.into_iter().map(|(_, r)| r).collect()
}

/// Capabilities a route declares (route-level overrides the model-level ones).
pub fn capabilities_match(entry: &Value, route: &Value, needs: &[String]) -> bool {
    let caps = at(route, &["capabilities"])
        .filter(|c| !c.is_null())
        .or_else(|| at(entry, &["capabilities"]));
    needs
        .iter()
        .all(|n| caps.and_then(|c| at(c, &[n])) == Some(&Value::Bool(true)))
}

/// Routes the router may try for `model`, in order, each with its static admission result.
/// `adapters` lists the providers that have an adapter configured in this deployment.
#[allow(clippy::too_many_arguments)] // mirrors the JSON op arguments one to one
pub fn plan_routes(
    policy: &Value,
    registry: &Value,
    evidence: &Value,
    env: &Value,
    model: &str,
    needs: &[String],
    adapters: &[String],
    now: i64,
) -> Value {
    let Some(entry) = find_model(registry, model) else {
        return json!({ "found": false, "routes": [] });
    };
    let routes: Vec<Value> = ordered_routes(policy, entry)
        .into_iter()
        .map(|r| {
            let provider = at(&r, &["provider"])
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let upstream = at(&r, &["upstream"])
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let outcome = if !capabilities_match(entry, &r, needs) {
                "capability_mismatch".to_owned()
            } else {
                let adm = admit_provider(&provider, &upstream, policy, evidence, env, now);
                if !adm.admitted {
                    adm.reason.to_owned()
                } else if !adapters.contains(&provider) {
                    "adapter_missing".to_owned()
                } else {
                    "ok".to_owned()
                }
            };
            json!({ "provider": provider, "upstream": upstream, "outcome": outcome })
        })
        .collect();
    json!({ "found": true, "routes": routes })
}

/// Public ids of models with at least one statically admitted route (GET /v1/models).
pub fn servable_models(
    policy: &Value,
    registry: &Value,
    evidence: &Value,
    env: &Value,
    adapters: &[String],
    now: i64,
) -> Vec<String> {
    arr(at(registry, &["models"]))
        .into_iter()
        .flatten()
        .filter(|m| {
            ordered_routes(policy, m).iter().any(|r| {
                let p = at(r, &["provider"]).and_then(Value::as_str).unwrap_or("");
                let u = at(r, &["upstream"]).and_then(Value::as_str).unwrap_or("");
                adapters.iter().any(|a| a == p)
                    && admit_provider(p, u, policy, evidence, env, now).admitted
            })
        })
        .filter_map(|m| at(m, &["id"]).and_then(Value::as_str).map(str::to_owned))
        .collect()
}

/// Daily self-check: coarse booleans/counts only, never evidence.
pub fn daily_report(
    policy: &Value,
    registry: &Value,
    evidence: &Value,
    env: &Value,
    ledger_configured: bool,
    now: i64,
) -> Value {
    let mut admitted = 0;
    let mut denied = 0;
    for m in arr(at(registry, &["models"])).into_iter().flatten() {
        for r in arr(at(m, &["routes"])).into_iter().flatten() {
            let p = at(r, &["provider"]).and_then(Value::as_str).unwrap_or("");
            let u = at(r, &["upstream"]).and_then(Value::as_str).unwrap_or("");
            if admit_provider(p, u, policy, evidence, env, now).admitted {
                admitted += 1
            } else {
                denied += 1
            }
        }
    }
    json!({
        "policy_ok": crate::policy::validate_policy(policy).ok,
        "ledger_configured": ledger_configured,
        "admitted_routes": admitted,
        "denied_routes": denied,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::*;

    fn registry() -> Value {
        json!({ "models": [{ "id": "default", "capabilities": { "chat": true, "stream": true, "tools": false, "json": true },
            "routes": [ { "provider": "alibaba", "upstream": "qwen-test" }, { "provider": "openai", "upstream": "gpt" }, { "provider": "tencent", "upstream": "@makers/test-model" } ] }] })
    }
    fn adapters() -> Vec<String> {
        vec!["tencent".into(), "alibaba".into()]
    }

    #[test]
    fn orders_routes_by_policy_and_drops_unknown_providers() {
        let r = ordered_routes(&base_policy(), find_model(&registry(), "default").unwrap());
        let names: Vec<&str> = r.iter().map(|x| x["provider"].as_str().unwrap()).collect();
        assert_eq!(names, vec!["tencent", "alibaba"]);
        assert!(find_model(&registry(), "nope").is_none());
    }

    #[test]
    fn plans_with_capabilities_admission_and_adapters() {
        let plan = plan_routes(
            &live_policy(),
            &registry(),
            &valid_evidence(),
            &live_env(),
            "default",
            &[],
            &adapters(),
            now(),
        );
        assert_eq!(plan["routes"][0]["outcome"], "ok");
        assert_eq!(plan["routes"][1]["outcome"], "ok");
        let tools = plan_routes(
            &live_policy(),
            &registry(),
            &valid_evidence(),
            &live_env(),
            "default",
            &["tools".into()],
            &adapters(),
            now(),
        );
        assert_eq!(tools["routes"][0]["outcome"], "capability_mismatch");
        let off = plan_routes(
            &live_policy(),
            &registry(),
            &valid_evidence(),
            &json!({}),
            "default",
            &[],
            &adapters(),
            now(),
        );
        assert_eq!(off["routes"][0]["outcome"], "live_flag_off");
        let no_adapter = plan_routes(
            &live_policy(),
            &registry(),
            &valid_evidence(),
            &live_env(),
            "default",
            &[],
            &["alibaba".into()],
            now(),
        );
        assert_eq!(no_adapter["routes"][0]["outcome"], "adapter_missing");
        assert_eq!(
            plan_routes(
                &live_policy(),
                &registry(),
                &valid_evidence(),
                &live_env(),
                "x",
                &[],
                &adapters(),
                now()
            )["found"],
            false
        );
    }

    #[test]
    fn servable_and_daily() {
        assert_eq!(
            servable_models(
                &live_policy(),
                &registry(),
                &valid_evidence(),
                &live_env(),
                &adapters(),
                now()
            ),
            vec!["default"]
        );
        assert!(
            servable_models(
                &live_policy(),
                &registry(),
                &valid_evidence(),
                &json!({}),
                &adapters(),
                now()
            )
            .is_empty()
        );
        let d = daily_report(
            &live_policy(),
            &registry(),
            &valid_evidence(),
            &live_env(),
            true,
            now(),
        );
        assert_eq!(
            d,
            json!({ "policy_ok": true, "ledger_configured": true, "admitted_routes": 2, "denied_routes": 1 })
        );
    }
}
