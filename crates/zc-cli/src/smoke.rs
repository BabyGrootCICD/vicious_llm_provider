//! Post-deploy smoke test against a deployed gateway.
//!   safe  : live flag off: chat must be 503, 0 tokens spent
//!   live  : ONE tiny chat (max_tokens 16) + one tiny stream
//!   probe : live config, 0 tokens: health, 401, model listed (CI)

use crate::http::{Http, Request};
use serde_json::{Value, json};
use std::time::Duration;

pub const MODEL: &str = "deepseek-v4-flash";

pub struct Smoke<'a> {
    pub base: &'a str,
    pub mode: &'a str,
    pub token: &'a str,
    pub health_retries: u32,
    pub retry_delay: Duration,
}

pub fn smoke(s: &Smoke, http: &dyn Http, log: &mut dyn FnMut(String)) -> Result<bool, String> {
    if !s.base.starts_with("https://") {
        return Err("--base must be an https:// URL".into());
    }
    if !["safe", "live", "probe"].contains(&s.mode) {
        return Err("--mode must be safe, live or probe".into());
    }
    let base = s.base.trim_end_matches('/');
    let mut all_ok = true;
    let mut check = |name: &str, ok: bool, detail: String| {
        all_ok &= ok;
        log(format!(
            "{}  {name}{}",
            if ok { "PASS" } else { "FAIL" },
            if detail.is_empty() {
                String::new()
            } else {
                format!("  ({detail})")
            }
        ));
    };
    let get = |path: &str, auth: bool| {
        let mut r = Request::get(format!("{base}{path}")).timeout(Duration::from_secs(30));
        if auth {
            r = r.header("authorization", format!("Bearer {}", s.token));
        }
        http.send(r)
    };
    let chat = |body: &Value, auth: bool| {
        let mut r = Request::post(format!("{base}/v1/chat/completions"), body.to_string())
            .header("content-type", "application/json")
            .timeout(Duration::from_secs(120));
        if auth {
            r = r.header("authorization", format!("Bearer {}", s.token));
        }
        http.send(r)
    };
    let status = |r: &Result<crate::http::Response, String>| r.as_ref().map_or(0, |r| r.status);
    let probe = json!({ "model": MODEL, "max_tokens": 16, "messages": [{ "role": "user", "content": "Reply with the single word OK." }] });

    // Edge Functions go live a little after Cloud Functions on a fresh deployment: retry briefly.
    let mut h = get("/health", false);
    let mut i = 0;
    while status(&h) == 404 && i < s.health_retries {
        std::thread::sleep(s.retry_delay);
        h = get("/health", false);
        i += 1;
    }
    check(
        "GET /health -> 200",
        status(&h) == 200,
        format!("got {}", status(&h)),
    );

    let no_auth = chat(&probe, false);
    check(
        "chat without token -> 401",
        status(&no_auth) == 401,
        format!("got {}", status(&no_auth)),
    );

    let m = get("/v1/models", true);
    let ids: Vec<String> = m
        .as_ref()
        .ok()
        .filter(|r| r.status == 200)
        .and_then(|r| r.json())
        .and_then(|j| j.get("data").and_then(Value::as_array).cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|x| x.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect();
    if s.mode == "safe" {
        check(
            "GET /v1/models lists nothing (safe mode)",
            status(&m) == 200 && ids.is_empty(),
            format!("status {}, {} models", status(&m), ids.len()),
        );
        let r = chat(&probe, true);
        let code = r
            .as_ref()
            .ok()
            .filter(|r| r.status == 503)
            .and_then(|r| r.json())
            .and_then(|j| {
                j.pointer("/error/code")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .unwrap_or_default();
        check(
            "chat -> 503 ZERO_COST_CAPACITY_EXHAUSTED (nothing reaches the model)",
            status(&r) == 503 && code == "ZERO_COST_CAPACITY_EXHAUSTED",
            format!("got {} {code}", status(&r)),
        );
    } else {
        check(
            &format!("GET /v1/models lists {MODEL}"),
            ids.iter().any(|i| i == MODEL),
            format!("status {}, [{}]", status(&m), ids.join(",")),
        );
    }
    if s.mode == "live" {
        let r = chat(&probe, true);
        let j = r
            .as_ref()
            .ok()
            .and_then(|r| r.json())
            .unwrap_or(Value::Null);
        let text = j
            .pointer("/choices/0/message/content")
            .and_then(Value::as_str)
            .unwrap_or("");
        let provider = r
            .as_ref()
            .ok()
            .and_then(|r| r.header("x-zero-cost-provider"))
            .unwrap_or("null")
            .to_owned();
        check(
            "chat -> 200 with content",
            status(&r) == 200 && !text.is_empty(),
            format!(
                "got {} {}; provider={provider}; usage={}",
                status(&r),
                j.pointer("/error/code")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
                j.get("usage").cloned().unwrap_or(Value::Null)
            ),
        );
        let mut stream_body = probe.clone();
        stream_body["stream"] = json!(true);
        let st = chat(&stream_body, true);
        let raw = st
            .as_ref()
            .ok()
            .filter(|r| r.status == 200)
            .map(|r| r.body.clone())
            .unwrap_or_default();
        check(
            "stream -> 200 SSE ending in [DONE]",
            status(&st) == 200 && raw.contains("data:") && raw.contains("[DONE]"),
            format!("got {}", status(&st)),
        );
    }
    log(format!(
        "SMOKE {} {}",
        s.mode.to_uppercase(),
        if all_ok { "PASS" } else { "FAIL" }
    ));
    Ok(all_ok)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::Response;
    use crate::http::fake::{Fake, ok};

    fn gateway(live: bool) -> impl Fn(&Request) -> Result<Response, String> {
        move |r: &Request| {
            let path = r.url.trim_start_matches("https://gw.example");
            let authed = r.headers.get("authorization").map(String::as_str) == Some("Bearer t0k");
            if path == "/health" {
                return ok(200, r#"{"status":"ok"}"#);
            }
            if !authed {
                return ok(401, r#"{"error":{"code":"invalid_api_key"}}"#);
            }
            if path == "/v1/models" {
                return ok(
                    200,
                    if live {
                        r#"{"data":[{"id":"deepseek-v4-flash"}]}"#
                    } else {
                        r#"{"data":[]}"#
                    },
                );
            }
            if !live {
                return ok(503, r#"{"error":{"code":"ZERO_COST_CAPACITY_EXHAUSTED"}}"#);
            }
            let body: Value = serde_json::from_str(r.body.as_deref().unwrap()).unwrap();
            assert!(body["max_tokens"].as_i64().unwrap() <= 16);
            if body["stream"] == json!(true) {
                return ok(200, "data: {\"choices\":[]}\n\ndata: [DONE]\n\n");
            }
            ok(
                200,
                r#"{"choices":[{"message":{"content":"OK"}}],"usage":{"total_tokens":20}}"#,
            )
        }
    }

    fn run(mode: &str, live: bool) -> bool {
        let s = Smoke {
            base: "https://gw.example",
            mode,
            token: "t0k",
            health_retries: 0,
            retry_delay: Duration::ZERO,
        };
        smoke(&s, &Fake::new(gateway(live)), &mut |_| {}).unwrap()
    }

    #[test]
    fn modes_pass_against_a_correct_gateway_and_fail_against_the_opposite() {
        assert!(run("safe", false));
        assert!(run("live", true));
        assert!(run("probe", true));
        assert!(!run("safe", true));
        assert!(!run("live", false));
        assert!(!run("probe", false));
    }

    #[test]
    fn refuses_non_https_and_bad_modes() {
        let http = Fake::new(|_| panic!("no network expected"));
        let bad = Smoke {
            base: "http://gw.example",
            mode: "safe",
            token: "x",
            health_retries: 0,
            retry_delay: Duration::ZERO,
        };
        assert!(smoke(&bad, &http, &mut |_| {}).is_err());
        let bad = Smoke {
            base: "https://gw.example",
            mode: "chaos",
            token: "x",
            health_retries: 0,
            retry_delay: Duration::ZERO,
        };
        assert!(smoke(&bad, &http, &mut |_| {}).is_err());
    }

    #[test]
    fn retries_health_while_edge_functions_propagate() {
        let calls = std::cell::Cell::new(0);
        let http = Fake::new(|r: &Request| {
            if r.url.ends_with("/health") {
                calls.set(calls.get() + 1);
                return if calls.get() < 3 {
                    ok(404, "")
                } else {
                    ok(200, "{}")
                };
            }
            gateway(true)(r)
        });
        let s = Smoke {
            base: "https://gw.example",
            mode: "probe",
            token: "t0k",
            health_retries: 5,
            retry_delay: Duration::ZERO,
        };
        assert!(smoke(&s, &http, &mut |_| {}).unwrap());
        assert_eq!(calls.get(), 3);
    }

    #[test]
    fn smoke_model_is_the_registry_model_routed_to_the_allowlisted_upstream() {
        let reg: Value = serde_json::from_str(zc_core::testkit::SHIPPED_REGISTRY).unwrap();
        let pol: Value = serde_json::from_str(zc_core::testkit::SHIPPED_POLICY).unwrap();
        let m = reg["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == MODEL)
            .unwrap();
        assert_eq!(
            m["routes"],
            json!([{ "provider": "tencent", "upstream": "@makers/deepseek-v4-flash" }])
        );
        assert!(
            pol["providers"]["tencent"]["allowed_models"]
                .as_array()
                .unwrap()
                .contains(&m["routes"][0]["upstream"])
        );
    }
}
