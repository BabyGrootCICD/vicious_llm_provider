//! WebAssembly ABI for zc-core. No wasm-bindgen: the host (src/core.ts) writes UTF-8 JSON into
//! memory obtained from `zc_alloc`, calls `zc_call(op, args)`, reads the JSON result at the
//! returned `(ptr << 32) | len`, and frees both buffers with `zc_free`.
//!
//! Every result is `{"ok":true,"result":...}` or `{"ok":false,"error":"..."}`; the host turns
//! an error into a fail-closed 503. The dispatch itself is plain Rust (`dispatch`) so it is
//! unit-tested natively.

use serde_json::{Value, json};
use zc_core::{auth, budget, classify, free_tier, policy, routes, validate};

fn s<'a>(a: &'a Value, k: &str) -> Result<&'a str, String> {
    a.get(k)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing string arg: {k}"))
}
fn opt_s<'a>(a: &'a Value, k: &str) -> Option<&'a str> {
    a.get(k).and_then(Value::as_str)
}
fn i(a: &Value, k: &str) -> Result<i64, String> {
    a.get(k)
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))
        .ok_or_else(|| format!("missing number arg: {k}"))
}
fn v<'a>(a: &'a Value, k: &str) -> &'a Value {
    a.get(k).unwrap_or(&Value::Null)
}
fn strings(a: &Value, k: &str) -> Vec<String> {
    a.get(k)
        .and_then(Value::as_array)
        .map(|x| {
            x.iter()
                .filter_map(|s| s.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

/// Run one operation. Unknown ops and bad arguments are errors (never a default "allow").
pub fn dispatch(op: &str, a: &Value) -> Result<Value, String> {
    Ok(match op {
        "validate_policy" => {
            let r = policy::validate_policy(v(a, "policy"));
            json!({ "ok": r.ok, "errors": r.errors })
        }
        "admit_provider" => policy::admit_provider(
            s(a, "provider")?,
            s(a, "model")?,
            v(a, "policy"),
            v(a, "evidence"),
            v(a, "env"),
            i(a, "now")?,
        )
        .to_json(),
        "parse_evidence" => opt_s(a, "raw")
            .and_then(policy::parse_evidence)
            .unwrap_or(Value::Null),
        "validate_chat_request" => {
            validate::validate_chat_request(v(a, "body"), v(a, "limits")).to_json()
        }
        "estimate_tokens" => json!(budget::estimate_tokens(v(a, "body"))),
        "budget_limit" => json!(budget::limit_for(
            v(a, "policy"),
            v(a, "evidence"),
            s(a, "provider")?,
            s(a, "model")?
        )),
        "ledger_key" => json!(budget::ledger_key(
            v(a, "policy"),
            s(a, "provider")?,
            s(a, "model")?,
            i(a, "now")?
        )),
        "studio_minute_cap" => json!(policy::studio_minute_cap(v(a, "policy"))),
        "disable_key" => json!(budget::disable_key(s(a, "provider")?, opt_s(a, "model"))),
        "reserve" => {
            match budget::reserve(i(a, "limit")?, s(a, "key")?, v(a, "raw"), i(a, "tokens")?) {
                budget::Reserve::Ok { key, new_used } => {
                    json!({ "ok": true, "key": key, "new_used": new_used })
                }
                budget::Reserve::Denied(reason) => json!({ "ok": false, "reason": reason }),
            }
        }
        "settle" => {
            let reserved = v(a, "reserved")
                .as_f64()
                .ok_or("missing number arg: reserved")?;
            json!(budget::settle(
                v(a, "raw"),
                reserved,
                v(a, "actual").as_f64()
            ))
        }
        "classify" => {
            let status = i(a, "status")?;
            classify::classify(s(a, "provider")?, status, opt_s(a, "code")).to_json()
        }
        "extract_error_code" => json!(classify::extract_error_code(v(a, "body"))),
        "is_allowed_alibaba_base_url" => {
            json!(opt_s(a, "url").is_some_and(classify::is_allowed_alibaba_base_url))
        }
        "sha256_hex" => json!(auth::sha256_hex(s(a, "text")?)),
        "parse_token_hashes" => json!(auth::parse_token_hashes(opt_s(a, "raw").unwrap_or(""))),
        "authenticate" => json!(auth::authenticate(
            opt_s(a, "header"),
            &strings(a, "hashes")
        )),
        "plan_routes" => routes::plan_routes(
            v(a, "policy"),
            v(a, "registry"),
            v(a, "evidence"),
            v(a, "env"),
            s(a, "model")?,
            &strings(a, "needs"),
            &strings(a, "adapters"),
            i(a, "now")?,
        ),
        "servable_models" => json!(routes::servable_models(
            v(a, "policy"),
            v(a, "registry"),
            v(a, "evidence"),
            v(a, "env"),
            &strings(a, "adapters"),
            i(a, "now")?
        )),
        "daily_report" => routes::daily_report(
            v(a, "policy"),
            v(a, "registry"),
            v(a, "evidence"),
            v(a, "env"),
            v(a, "ledger_configured") == &Value::Bool(true),
            i(a, "now")?,
        ),
        "free_tier_constants" => json!({
            "flag_key": free_tier::FLAG_KEY,
            "legacy_tokens_key": free_tier::LEGACY_TOKENS_KEY,
            "legacy_migrated_key": free_tier::LEGACY_MIGRATED_KEY,
            "resources": free_tier::OFFICIAL.iter().map(|(r, ..)| *r).collect::<Vec<_>>(),
        }),
        "free_tier_key" => json!(free_tier::key(
            v(a, "policy"),
            s(a, "resource")?,
            i(a, "now")?
        )),
        "free_tier_count" => {
            match free_tier::count(v(a, "policy"), s(a, "resource")?, v(a, "raw")) {
                Some((new, exhausted)) => json!({ "ok": true, "new": new, "exhausted": exhausted }),
                None => json!({ "ok": false }),
            }
        }
        "free_tier_exhausted" => {
            let used = v(a, "used").as_f64().ok_or("missing number arg: used")?;
            json!(free_tier::exhausted(
                v(a, "policy"),
                s(a, "resource")?,
                used
            ))
        }
        "free_tier_pause_flag" => {
            free_tier::pause_flag(v(a, "policy"), s(a, "resource")?, i(a, "now")?)
        }
        "free_tier_renewal" => {
            free_tier::renewal(v(a, "policy"), v(a, "flag"), v(a, "used"), i(a, "now")?)
        }
        "usage_report" => {
            free_tier::usage_report(v(a, "policy"), v(a, "used"), v(a, "flag"), i(a, "now")?)
        }
        "iso" => json!(zc_core::time::to_iso(i(a, "ms")?)),
        "version" => json!(env!("CARGO_PKG_VERSION")),
        other => return Err(format!("unknown op: {other}")),
    })
}

/// JSON in, JSON envelope out (both as strings), for native callers and tests.
pub fn call_json(op: &str, args: &str) -> String {
    let out = serde_json::from_str::<Value>(args)
        .map_err(|e| format!("bad JSON args: {e}"))
        .and_then(|a| dispatch(op, &a));
    match out {
        Ok(result) => json!({ "ok": true, "result": result }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
    .to_string()
}

#[cfg(target_arch = "wasm32")]
mod abi {
    use std::alloc::{Layout, alloc, dealloc};

    #[unsafe(no_mangle)]
    pub extern "C" fn zc_alloc(len: u32) -> *mut u8 {
        if len == 0 {
            return std::ptr::NonNull::<u8>::dangling().as_ptr();
        }
        // SAFETY: non-zero size, alignment 1.
        unsafe { alloc(Layout::from_size_align_unchecked(len as usize, 1)) }
    }

    /// # Safety
    /// `ptr`/`len` must come from `zc_alloc` (or a `zc_call` result) and be freed once.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn zc_free(ptr: *mut u8, len: u32) {
        if len != 0 {
            unsafe { dealloc(ptr, Layout::from_size_align_unchecked(len as usize, 1)) }
        }
    }

    /// # Safety
    /// The pointers must reference `len` bytes of valid memory written by the host.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn zc_call(
        op_ptr: *const u8,
        op_len: u32,
        args_ptr: *const u8,
        args_len: u32,
    ) -> u64 {
        let op = unsafe { std::slice::from_raw_parts(op_ptr, op_len as usize) };
        let args = unsafe { std::slice::from_raw_parts(args_ptr, args_len as usize) };
        let out = match (std::str::from_utf8(op), std::str::from_utf8(args)) {
            (Ok(op), Ok(args)) => super::call_json(op, args),
            _ => r#"{"ok":false,"error":"arguments are not UTF-8"}"#.to_owned(),
        };
        let bytes = out.into_bytes().into_boxed_slice();
        let len = bytes.len() as u64;
        let ptr = Box::into_raw(bytes) as *mut u8 as u64;
        (ptr << 32) | len
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zc_core::testkit::*;

    #[test]
    fn envelope_and_errors() {
        let ok: Value =
            serde_json::from_str(&call_json("sha256_hex", r#"{"text":"abc"}"#)).unwrap();
        assert_eq!(
            ok["result"],
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let bad: Value = serde_json::from_str(&call_json("nope", "{}")).unwrap();
        assert_eq!(bad, json!({ "ok": false, "error": "unknown op: nope" }));
        let bad: Value = serde_json::from_str(&call_json("admit_provider", "{}")).unwrap();
        assert_eq!(bad["ok"], false);
        let bad: Value = serde_json::from_str(&call_json("sha256_hex", "{not json")).unwrap();
        assert_eq!(bad["ok"], false);
    }

    #[test]
    fn free_tier_ops_through_dispatch() {
        let p = base_policy();
        let c = dispatch("free_tier_constants", &json!({})).unwrap();
        assert_eq!(c["flag_key"], "disabled/free-tier");
        assert_eq!(c["resources"].as_array().unwrap().len(), 5);
        let key = dispatch(
            "free_tier_key",
            &json!({ "policy": p, "resource": "cloud_executions", "now": now() }),
        )
        .unwrap();
        assert_eq!(key, "budget/tencent/cloud_executions/2026-10-29");
        let n = dispatch(
            "free_tier_count",
            &json!({ "policy": p, "resource": "cloud_executions", "raw": 799_999 }),
        )
        .unwrap();
        assert_eq!(
            n,
            json!({ "ok": true, "new": 800_000.0, "exhausted": true })
        );
        let bad = dispatch(
            "free_tier_count",
            &json!({ "policy": p, "resource": "cloud_executions", "raw": "x" }),
        )
        .unwrap();
        assert_eq!(bad, json!({ "ok": false }));
        let flag = dispatch(
            "free_tier_pause_flag",
            &json!({ "policy": p, "resource": "model_tokens", "now": now() }),
        )
        .unwrap();
        assert_eq!(flag["resource"], "model_tokens");
        let r = dispatch(
            "free_tier_renewal",
            &json!({ "policy": p, "flag": flag, "used": {}, "now": now() }),
        )
        .unwrap();
        assert_eq!(r["reason"], "cycle_not_renewed");
        let u = dispatch(
            "usage_report",
            &json!({ "policy": p, "used": {}, "flag": null, "now": now() }),
        )
        .unwrap();
        assert_eq!(u["resources"]["model_tokens"]["cap"], 400_000);
        assert!(
            dispatch(
                "free_tier_exhausted",
                &json!({ "policy": p, "resource": "kv_bytes" })
            )
            .is_err()
        );
    }

    #[test]
    fn admit_through_dispatch() {
        let args = json!({ "provider": "tencent", "model": "@makers/test-model", "policy": live_policy(), "evidence": valid_evidence(), "env": live_env(), "now": now() });
        assert_eq!(
            dispatch("admit_provider", &args).unwrap(),
            json!({ "admitted": true, "reason": "ok" })
        );
        let r = dispatch(
            "reserve",
            &json!({ "limit": 10, "key": "k", "raw": null, "tokens": 20 }),
        )
        .unwrap();
        assert_eq!(r, json!({ "ok": false, "reason": "budget_exhausted" }));
        assert_eq!(
            dispatch(
                "settle",
                &json!({ "raw": 50, "reserved": 20, "actual": null })
            )
            .unwrap(),
            Value::Null
        );
        assert_eq!(dispatch("classify", &json!({ "provider": "alibaba", "status": 403, "code": "AllocationQuota.FreeTierOnly" })).unwrap()["disable"], "model");
        assert_eq!(
            dispatch("parse_evidence", &json!({ "raw": "{}" })).unwrap(),
            Value::Null
        );
    }
}
