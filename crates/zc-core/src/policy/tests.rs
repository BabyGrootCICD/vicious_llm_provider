// Port of tests/policy.test.js.
use super::*;
use crate::testkit::*;
use crate::time::{DAY, HOUR, MINUTE};

type Mutate = fn(&mut Value);
type Case<'a> = (&'a str, Box<dyn Fn(&mut Value)>, &'a str);

fn admit(
    provider: &str,
    model: &str,
    policy: Option<Value>,
    evidence: Option<Value>,
    env: Option<Value>,
) -> Admission {
    admit_provider(
        provider,
        model,
        &policy.unwrap_or_else(live_policy),
        &evidence.unwrap_or_else(valid_evidence),
        &env.unwrap_or_else(live_env),
        now(),
    )
}

fn ev(f: impl FnOnce(&mut Value)) -> Option<Value> {
    let mut e = valid_evidence();
    f(&mut e);
    Some(e)
}

#[test]
fn shipped_config_serves_nothing_without_live_flag_and_fresh_evidence() {
    let p = base_policy();
    let m = "@makers/deepseek-v4-flash";
    assert!(
        !admit_provider(
            "tencent",
            m,
            &p,
            &valid_evidence(),
            &json!({"TENCENT_LIVE": "0"}),
            now()
        )
        .admitted
    );
    assert!(!admit_provider("tencent", m, &p, &Value::Null, &live_env(), now()).admitted);
    assert!(
        !admit_provider(
            "tencent",
            "@makers/other",
            &p,
            &valid_evidence(),
            &live_env(),
            now()
        )
        .admitted
    );
}

#[test]
fn shipped_policy_is_valid_tencent_deepseek_only_alibaba_disabled() {
    let p = base_policy();
    assert_eq!(
        validate_policy(&p),
        PolicyCheck {
            ok: true,
            errors: vec![]
        }
    );
    assert_eq!(p["providers"]["tencent"]["enabled"], json!(true));
    assert_eq!(
        p["providers"]["tencent"]["allowed_models"],
        json!(["@makers/deepseek-v4-flash"])
    );
    assert_eq!(p["providers"]["alibaba"]["enabled"], json!(false));
    assert_eq!(p["providers"]["alibaba"]["allowed_models"], json!([]));
}

#[test]
fn policy_rejects_unsafe_mutations() {
    let cases: &[(&str, Mutate)] = &[
        ("budget above zero", |p| {
            p["billing"]["maximum_usd"] = json!(1)
        }),
        ("lifetime budget above zero", |p| {
            p["billing"]["maximum_lifetime_usd"] = json!(0.01)
        }),
        ("default allow", |p| {
            p["billing"]["default_action"] = json!("allow")
        }),
        ("paid fallback allowed", |p| {
            p["billing"]["paid_fallback"] = json!("allowed")
        }),
        ("auto upgrade allowed", |p| {
            p["billing"]["auto_upgrade"] = json!("allowed")
        }),
        ("unknown billing allowed", |p| {
            p["billing"]["unknown_billing"] = json!("allowed")
        }),
        ("safety ratio above 0.8", |p| {
            p["billing"]["budget_safety_ratio"] = json!(0.95)
        }),
        ("Pro plan", |p| {
            p["infrastructure"]["required_plan"] = json!("pro")
        }),
        ("unknown resource (gpu)", |p| {
            p["infrastructure"]["resources"]["gpu"] = json!(true)
        }),
        ("sandbox enabled", |p| {
            p["infrastructure"]["resources"]["sandbox"] = json!(true)
        }),
        ("unknown provider", |p| {
            p["providers"]["openai"] = json!({"role": "fallback"})
        }),
        ("alibaba auto-enable", |p| {
            p["providers"]["alibaba"]["auto_enable"] = json!(true)
        }),
        ("alibaba outside Singapore", |p| {
            p["providers"]["alibaba"]["region"] = json!("cn-beijing")
        }),
        ("alibaba forbidden list weakened", |p| {
            p["providers"]["alibaba"]["forbidden"] = json!(["gpu"])
        }),
        ("alibaba requirement relaxed", |p| {
            p["providers"]["alibaba"]["requirements"]["free_quota_only"] = json!(false)
        }),
        ("fallback on refusal", |p| {
            p["routing"]["fallback_on_refusal"] = json!(true)
        }),
        ("fallback on unknown billing", |p| {
            p["routing"]["fallback_on_unknown_billing"] = json!(true)
        }),
        ("retry after partial stream", |p| {
            p["routing"]["fallback_after_partial_stream"] = json!(true)
        }),
        ("alibaba as primary", |p| {
            p["routing"]["order"] = json!(["alibaba.model_studio", "tencent.models"])
        }),
        ("sandbox in routing", |p| {
            p["routing"]["order"] = json!(["tencent.models", "tencent.sandbox"])
        }),
        ("exhaustion not 503", |p| {
            p["routing"]["exhaustion"]["http_status"] = json!(200)
        }),
        ("too many retries", |p| {
            p["routing"]["max_retries"] = json!(5)
        }),
        ("body limit above Cloud Functions limit", |p| {
            p["limits"]["max_body_bytes"] = json!(10_000_000)
        }),
        ("bad default_thinking", |p| {
            p["limits"]["default_thinking"] = json!("max")
        }),
        ("card rule not capped_only", |p| {
            p["billing"]["payment_card"]["allowed"] = json!("any")
        }),
        ("card limit above hard maximum", |p| {
            p["billing"]["payment_card"]["max_limit_usd"] = json!(100)
        }),
        ("credit cards allowed", |p| {
            p["billing"]["payment_card"]["allowed_types"] = json!(["virtual", "credit"])
        }),
        ("cost guard optional", |p| {
            p["billing"]["cost_guard"]["required_when_card_bound"] = json!(false)
        }),
        ("monthly spend tolerance", |p| {
            p["billing"]["cost_guard"]["max_month_spend_usd"] = json!(1)
        }),
        ("tencent missing", |p| {
            p["providers"]
                .as_object_mut()
                .unwrap()
                .remove("tencent")
                .map(|_| ())
                .unwrap()
        }),
    ];
    for (name, mutate) in cases {
        let mut p = base_policy();
        mutate(&mut p);
        assert!(!validate_policy(&p).ok, "policy should reject: {name}");
    }
    assert!(!validate_policy(&json!("nope")).ok);
}

#[test]
fn shipped_disabled_policy_denies_every_provider() {
    for provider in ["tencent", "alibaba"] {
        assert!(
            !admit_provider(
                provider,
                "x",
                &base_policy(),
                &valid_evidence(),
                &live_env(),
                now()
            )
            .admitted
        );
    }
}

#[test]
fn valid_evidence_admits_both_providers() {
    assert_eq!(
        admit("tencent", "@makers/test-model", None, None, None),
        Admission {
            admitted: true,
            reason: "ok"
        }
    );
    assert_eq!(
        admit("alibaba", "qwen-test", None, None, None),
        Admission {
            admitted: true,
            reason: "ok"
        }
    );
}

#[test]
fn enabling_without_evidence_is_denied() {
    assert_eq!(
        admit("alibaba", "qwen-test", None, Some(Value::Null), None).reason,
        "no_alibaba_evidence"
    );
    assert_eq!(
        admit(
            "tencent",
            "@makers/test-model",
            None,
            Some(Value::Null),
            None
        )
        .reason,
        "no_tencent_evidence"
    );
}

#[test]
fn live_flag_must_be_set() {
    assert_eq!(
        admit("tencent", "@makers/test-model", None, None, Some(json!({}))).reason,
        "live_flag_off"
    );
    assert_eq!(
        admit(
            "alibaba",
            "qwen-test",
            None,
            None,
            Some(json!({"TENCENT_LIVE": "1"}))
        )
        .reason,
        "live_flag_off"
    );
}

#[test]
fn model_must_be_allowlisted_and_policy_valid() {
    assert_eq!(
        admit("alibaba", "qwen-max", None, None, None).reason,
        "model_not_allowlisted"
    );
    let mut p = live_policy();
    p["billing"]["maximum_usd"] = json!(10);
    assert_eq!(
        admit("tencent", "@makers/test-model", Some(p), None, None).reason,
        "policy_invalid"
    );
    assert_eq!(
        admit("openai", "x", None, None, None).reason,
        "unknown_provider"
    );
}

fn card() -> Value {
    json!({ "type": "virtual", "spend_limit_usd": 2, "auto_top_up": false, "verified_at": iso(now() - HOUR) })
}

#[test]
fn capped_virtual_card_within_policy_is_admitted() {
    let e = ev(|e| {
        e["tencent"]["payment_method_bound"] = json!(true);
        e["tencent"]["payment_card"] = card();
        e["tencent"]["auto_payment"] = json!(false);
    });
    assert_eq!(
        admit("tencent", "@makers/test-model", None, e, None),
        Admission {
            admitted: true,
            reason: "ok"
        }
    );
}

#[test]
fn tencent_evidence_denials() {
    let bind = |e: &mut Value, c: Value| {
        e["tencent"]["payment_method_bound"] = json!(true);
        e["tencent"]["payment_card"] = c;
    };
    let with = |k: &str, v: Value| {
        let mut c = card();
        if v.is_null() {
            c.as_object_mut().unwrap().remove(k);
        } else {
            c[k] = v;
        }
        c
    };
    let cases: Vec<Case> = vec![
        (
            "paid plan",
            Box::new(|e| e["tencent"]["plan"] = json!("pro")),
            "tencent_plan_not_free",
        ),
        (
            "card bound, cap undocumented",
            Box::new(|e| e["tencent"]["payment_method_bound"] = json!(true)),
            "payment_card_undocumented",
        ),
        (
            "credit card",
            Box::new(move |e| bind(e, with("type", json!("credit")))),
            "payment_card_not_capped_type",
        ),
        (
            "limit above policy",
            Box::new(move |e| bind(e, with("spend_limit_usd", json!(50)))),
            "payment_card_limit_too_high",
        ),
        (
            "limit unknown",
            Box::new(move |e| bind(e, with("spend_limit_usd", Value::Null))),
            "payment_card_limit_too_high",
        ),
        (
            "auto payment on",
            Box::new(move |e| {
                bind(e, card());
                e["tencent"]["auto_payment"] = json!(true);
            }),
            "tencent_auto_payment_enabled",
        ),
        (
            "auto payment undocumented",
            Box::new(move |e| bind(e, card())),
            "tencent_auto_payment_enabled",
        ),
        (
            "auto top-up on",
            Box::new(move |e| bind(e, with("auto_top_up", json!(true)))),
            "payment_card_auto_top_up",
        ),
        (
            "stale card evidence",
            Box::new(move |e| bind(e, with("verified_at", json!(iso(now() - 30 * DAY))))),
            "payment_card_evidence_stale",
        ),
        (
            "payment method unknown",
            Box::new(|e| {
                e["tencent"]
                    .as_object_mut()
                    .unwrap()
                    .remove("payment_method_bound");
            }),
            "tencent_payment_method_bound",
        ),
        (
            "auto renew",
            Box::new(|e| e["tencent"]["auto_renew"] = json!(true)),
            "tencent_auto_renew_not_disabled",
        ),
        (
            "stale attestation",
            Box::new(|e| e["tencent"]["verified_at"] = json!(iso(now() - 8 * DAY))),
            "tencent_evidence_stale",
        ),
        (
            "future attestation",
            Box::new(|e| e["tencent"]["verified_at"] = json!(iso(now() + DAY))),
            "tencent_evidence_stale",
        ),
        (
            "pricing unverified",
            Box::new(|e| {
                e["tencent"]
                    .as_object_mut()
                    .unwrap()
                    .remove("pricing_verified_at");
            }),
            "tencent_pricing_unverified",
        ),
        (
            "placeholder operator",
            Box::new(|e| e["tencent"]["operator"] = json!("REPLACE_ME")),
            "tencent_evidence_no_operator",
        ),
    ];
    for (name, mutate, reason) in cases {
        assert_eq!(
            admit(
                "tencent",
                "@makers/test-model",
                None,
                ev(|e| mutate(e)),
                None
            )
            .reason,
            reason,
            "{name}"
        );
    }
}

#[test]
fn alibaba_evidence_denials() {
    let rm = |e: &mut Value, k: &str| {
        e["alibaba"]["models"][0].as_object_mut().unwrap().remove(k);
    };
    let cases: Vec<Case> = vec![
        (
            "arrears unknown",
            Box::new(|e| {
                e["alibaba"].as_object_mut().unwrap().remove("arrears");
            }),
            "alibaba_account_arrears_unknown",
        ),
        (
            "account in arrears",
            Box::new(|e| e["alibaba"]["arrears"] = json!(true)),
            "alibaba_account_arrears_unknown",
        ),
        (
            "shared account",
            Box::new(|e| e["alibaba"]["dedicated_account"] = json!(false)),
            "alibaba_account_not_dedicated",
        ),
        (
            "account wrong region",
            Box::new(|e| e["alibaba"]["region"] = json!("cn-beijing")),
            "alibaba_wrong_region",
        ),
        (
            "no model evidence",
            Box::new(|e| e["alibaba"]["models"] = json!([])),
            "no_model_evidence",
        ),
        (
            "model wrong region",
            Box::new(|e| e["alibaba"]["models"][0]["region"] = json!("us-east-1")),
            "model_wrong_region",
        ),
        (
            "free quota only off",
            Box::new(|e| e["alibaba"]["models"][0]["free_quota_only"] = json!(false)),
            "free_quota_only_not_enabled",
        ),
        (
            "switch not propagated",
            Box::new(|e| {
                e["alibaba"]["models"][0]["free_quota_only_enabled_at"] =
                    json!(iso(now() - 10 * MINUTE))
            }),
            "free_quota_only_not_propagated",
        ),
        (
            "stale model evidence",
            Box::new(|e| e["alibaba"]["models"][0]["verified_at"] = json!(iso(now() - 9 * DAY))),
            "model_evidence_stale",
        ),
        (
            "free quota expired",
            Box::new(|e| e["alibaba"]["models"][0]["expires_at"] = json!(iso(now() - 1))),
            "free_quota_expired",
        ),
        (
            "expiry missing",
            Box::new(move |e| rm(e, "expires_at")),
            "free_quota_expired",
        ),
        (
            "free tokens unknown",
            Box::new(move |e| rm(e, "free_tokens")),
            "free_tokens_invalid",
        ),
        (
            "all-models key",
            Box::new(|e| e["alibaba"]["models"][0]["key_scope"] = json!("all")),
            "api_key_not_custom_scoped",
        ),
        (
            "key scope excludes model",
            Box::new(|e| e["alibaba"]["models"][0]["key_models"] = json!(["other"])),
            "api_key_scope_excludes_model",
        ),
        (
            "key can call unverified model",
            Box::new(|e| {
                e["alibaba"]["models"][0]["key_models"] = json!(["qwen-test", "qwen-max"])
            }),
            "api_key_scope_includes_unverified_model",
        ),
        (
            "no screenshot hash",
            Box::new(|e| e["alibaba"]["models"][0]["screenshot_sha256"] = json!("0".repeat(64))),
            "missing_screenshot_hash",
        ),
    ];
    for (name, mutate, reason) in cases {
        assert_eq!(
            admit("alibaba", "qwen-test", None, ev(|e| mutate(e)), None).reason,
            reason,
            "{name}"
        );
    }
}

#[test]
fn parse_evidence_fails_closed() {
    assert_eq!(parse_evidence(""), None);
    assert_eq!(parse_evidence("   "), None);
    assert_eq!(parse_evidence("{nope"), None);
    assert_eq!(parse_evidence(r#"{"schema_version":2}"#), None);
    assert_eq!(
        parse_evidence(&valid_evidence().to_string()).unwrap()["schema_version"],
        json!(1)
    );
}

#[test]
fn is_fresh_rejects_invalid_dates() {
    assert!(!is_fresh(
        Some(&json!("not-a-date")),
        now(),
        EVIDENCE_MAX_AGE_MS
    ));
    assert!(!is_fresh(None, now(), EVIDENCE_MAX_AGE_MS));
    assert!(!is_fresh(Some(&json!(12345)), now(), EVIDENCE_MAX_AGE_MS));
    assert!(
        is_fresh(
            Some(&json!(iso(now() + 4 * MINUTE))),
            now(),
            EVIDENCE_MAX_AGE_MS
        ),
        "within clock skew"
    );
}

#[test]
fn route_providers_maps_order() {
    assert_eq!(
        route_providers(&base_policy()),
        vec!["studio", "modal", "tencent", "alibaba"]
    );
    assert_eq!(route_providers(&json!({})), Vec::<&str>::new());
}

// ---- Cloud Studio (self-hosted free GPU) ------------------------------------------------

const STUDIO_MODEL: &str = "huihui_ai/llama3.2-abliterate:3b";

fn studio_env() -> Value {
    json!({ "TENCENT_LIVE": "1", "STUDIO_LIVE": "1" })
}

#[test]
fn shipped_studio_policy_is_valid_and_capped_at_80_percent() {
    let p = base_policy();
    assert!(validate_policy(&p).ok, "{:?}", validate_policy(&p).errors);
    assert_eq!(
        p["providers"]["studio"]["allowed_models"],
        json!([STUDIO_MODEL])
    );
    assert_eq!(p["providers"]["studio"]["idle_stop_minutes"], json!(10));
    assert_eq!(studio_minute_cap(&p), 8_000);
    assert_eq!(studio_minute_cap(&json!({})), 0);
}

#[test]
fn studio_admission_needs_live_flag_allowlist_and_tencent_evidence() {
    let p = base_policy();
    let ok = |env: &Value, ev: &Value, m: &str| admit_provider("studio", m, &p, ev, env, now());
    assert!(ok(&studio_env(), &valid_evidence(), STUDIO_MODEL).admitted);
    assert_eq!(
        ok(
            &json!({"STUDIO_LIVE": "0"}),
            &valid_evidence(),
            STUDIO_MODEL
        )
        .reason,
        "live_flag_off"
    );
    assert_eq!(
        ok(&studio_env(), &valid_evidence(), "dolphin3").reason,
        "model_not_allowlisted"
    );
    assert_eq!(
        ok(&studio_env(), &Value::Null, STUDIO_MODEL).reason,
        "no_tencent_evidence"
    );
    let mut paid = valid_evidence();
    paid["tencent"]["plan"] = json!("standard");
    assert_eq!(
        ok(&studio_env(), &paid, STUDIO_MODEL).reason,
        "tencent_plan_not_free"
    );
}

#[test]
fn studio_policy_rejects_raised_quota_and_bad_fields() {
    let cases: Vec<Case> = vec![
        (
            "raised quota",
            Box::new(|p| p["providers"]["studio"]["gpu_free_minutes_monthly"] = json!(10_001)),
            "gpu_free_minutes_monthly",
        ),
        (
            "zero quota",
            Box::new(|p| p["providers"]["studio"]["gpu_free_minutes_monthly"] = json!(0)),
            "gpu_free_minutes_monthly",
        ),
        (
            "idle too long",
            Box::new(|p| p["providers"]["studio"]["idle_stop_minutes"] = json!(31)),
            "idle_stop_minutes",
        ),
        (
            "idle zero",
            Box::new(|p| p["providers"]["studio"]["idle_stop_minutes"] = json!(0)),
            "idle_stop_minutes",
        ),
        (
            "role",
            Box::new(|p| p["providers"]["studio"]["role"] = json!("primary")),
            "providers.studio.role",
        ),
        (
            "service",
            Box::new(|p| p["providers"]["studio"]["service"] = json!("hai")),
            "providers.studio.service",
        ),
        (
            "source",
            Box::new(|p| p["providers"]["studio"]["quota_source"] = json!("x")),
            "quota_source",
        ),
        (
            "models",
            Box::new(|p| p["providers"]["studio"]["allowed_models"] = json!("x")),
            "allowed_models",
        ),
        (
            "order head",
            Box::new(|p| p["routing"]["order"] = json!(["alibaba.model_studio", "tencent.models"])),
            "must start with",
        ),
        (
            "order no makers",
            Box::new(|p| p["routing"]["order"] = json!(["tencent.studio"])),
            "must include tencent.models",
        ),
        (
            "alibaba before makers",
            Box::new(|p| {
                p["routing"]["order"] =
                    json!(["tencent.studio", "alibaba.model_studio", "tencent.models"])
            }),
            "before alibaba",
        ),
    ];
    for (name, mutate, needle) in cases {
        let mut p = base_policy();
        mutate(&mut p);
        let r = validate_policy(&p);
        assert!(!r.ok, "{name}");
        assert!(
            r.errors.iter().any(|e| e.contains(needle)),
            "{name}: {:?}",
            r.errors
        );
    }
}

// ---- Modal (Starter credit, llama.cpp GPU) -------------------------------------------------

const MODAL_MODEL: &str = "gemma-4-31b-heretic";

fn modal_evidence() -> Value {
    let mut e = valid_evidence();
    e["modal"] = json!({
        "plan": "starter", "spend_limit_usd": 0, "workspace_budget_usd": 30,
        "payment_method_bound": true,
        "payment_card": { "type": "virtual", "spend_limit_usd": 5, "auto_top_up": false,
                          "verified_at": iso(now() - DAY) },
        "verified_at": iso(now() - DAY), "operator": "tester"
    });
    e
}

#[test]
fn shipped_modal_policy_is_valid_and_capped_at_80_percent() {
    let p = base_policy();
    assert!(validate_policy(&p).ok, "{:?}", validate_policy(&p).errors);
    assert_eq!(
        p["providers"]["modal"]["allowed_models"],
        json!([MODAL_MODEL])
    );
    assert_eq!(modal_usd_cap(&p), 24.0);
    assert_eq!(modal_usd_cap(&json!({})), 0.0);
}

#[test]
fn modal_admission_needs_live_flag_and_capped_account_evidence() {
    let p = base_policy();
    let env = json!({ "MODAL_LIVE": "1" });
    let ok = |env: &Value, ev: &Value, m: &str| admit_provider("modal", m, &p, ev, env, now());
    assert!(ok(&env, &modal_evidence(), MODAL_MODEL).admitted);
    assert_eq!(
        ok(&json!({}), &modal_evidence(), MODAL_MODEL).reason,
        "live_flag_off"
    );
    assert_eq!(
        ok(&env, &modal_evidence(), "other").reason,
        "model_not_allowlisted"
    );
    assert_eq!(
        ok(&env, &valid_evidence(), MODAL_MODEL).reason,
        "no_modal_evidence"
    );
    let cases: Vec<(Mutate, &str)> = vec![
        (
            |e| e["modal"]["plan"] = json!("team"),
            "modal_plan_not_starter",
        ),
        (
            |e| e["modal"]["spend_limit_usd"] = json!(10),
            "modal_spend_limit_not_zero",
        ),
        (
            |e| e["modal"]["workspace_budget_usd"] = json!(31),
            "modal_budget_above_credit",
        ),
        (
            |e| e["modal"]["workspace_budget_usd"] = json!(0),
            "modal_budget_above_credit",
        ),
        (
            |e| e["modal"]["payment_card"]["type"] = json!("credit"),
            "payment_card_not_capped_type",
        ),
        (
            |e| e["modal"]["payment_card"]["spend_limit_usd"] = json!(50),
            "payment_card_limit_too_high",
        ),
        (
            |e| e["modal"]["payment_card"]["auto_top_up"] = json!(true),
            "payment_card_auto_top_up",
        ),
        (
            |e| e["modal"]["payment_method_bound"] = Value::Null,
            "modal_payment_method_bound",
        ),
        (
            |e| e["modal"]["verified_at"] = json!("2020-01-01T00:00:00Z"),
            "modal_evidence_stale",
        ),
        (
            |e| e["modal"]["operator"] = json!("REPLACE_ME"),
            "modal_evidence_no_operator",
        ),
    ];
    for (mutate, reason) in cases {
        let mut e = modal_evidence();
        mutate(&mut e);
        assert_eq!(ok(&env, &e, MODAL_MODEL).reason, reason);
    }
    // No card bound: nothing to cap.
    let mut e = modal_evidence();
    e["modal"]["payment_method_bound"] = json!(false);
    e["modal"].as_object_mut().unwrap().remove("payment_card");
    assert!(ok(&env, &e, MODAL_MODEL).admitted);
}

#[test]
fn modal_policy_rejects_raised_credit_and_bad_fields() {
    let cases: Vec<Case> = vec![
        (
            "raised credit",
            Box::new(|p| p["providers"]["modal"]["monthly_credit_usd"] = json!(31)),
            "monthly_credit_usd",
        ),
        (
            "zero credit",
            Box::new(|p| p["providers"]["modal"]["monthly_credit_usd"] = json!(0)),
            "monthly_credit_usd",
        ),
        (
            "idle too long",
            Box::new(|p| p["providers"]["modal"]["idle_stop_seconds"] = json!(901)),
            "idle_stop_seconds",
        ),
        (
            "idle too short",
            Box::new(|p| p["providers"]["modal"]["idle_stop_seconds"] = json!(59)),
            "idle_stop_seconds",
        ),
        (
            "two containers",
            Box::new(|p| p["providers"]["modal"]["max_containers"] = json!(2)),
            "max_containers",
        ),
        (
            "role",
            Box::new(|p| p["providers"]["modal"]["role"] = json!("primary")),
            "providers.modal.role",
        ),
        (
            "service",
            Box::new(|p| p["providers"]["modal"]["service"] = json!("modal-team")),
            "providers.modal.service",
        ),
        (
            "source",
            Box::new(|p| p["providers"]["modal"]["quota_source"] = json!("x")),
            "providers.modal.quota_source",
        ),
        (
            "models",
            Box::new(|p| p["providers"]["modal"]["allowed_models"] = json!("x")),
            "providers.modal.allowed_models",
        ),
        (
            "modal first",
            Box::new(|p| p["routing"]["order"] = json!(["modal.serverless", "tencent.models"])),
            "must start with",
        ),
    ];
    for (name, mutate, needle) in cases {
        let mut p = base_policy();
        mutate(&mut p);
        let r = validate_policy(&p);
        assert!(!r.ok, "{name}");
        assert!(
            r.errors.iter().any(|e| e.contains(needle)),
            "{name}: {:?}",
            r.errors
        );
    }
}
