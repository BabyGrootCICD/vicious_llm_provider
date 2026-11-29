//! Tencent Cloud API v3 client (TC3-HMAC-SHA256). Never logs credentials.

use crate::http::{Http, Request};
use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use zc_core::time::{DAY, civil_from_days};

type HmacSha256 = Hmac<Sha256>;

fn sha256_hex(s: &str) -> String {
    hex::encode(Sha256::digest(s.as_bytes()))
}

fn hmac(key: &[u8], msg: &str) -> Vec<u8> {
    let mut m = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    m.update(msg.as_bytes());
    m.finalize().into_bytes().to_vec()
}

pub struct Sign<'a> {
    pub secret_id: &'a str,
    pub secret_key: &'a str,
    pub service: &'a str,
    pub host: &'a str,
    pub action: &'a str,
    pub version: &'a str,
    pub payload: &'a str,
    pub timestamp: i64,
    pub region: Option<&'a str>,
}

pub fn sign_request(s: &Sign) -> BTreeMap<String, String> {
    let (y, m, d) = civil_from_days(s.timestamp * 1000 / DAY);
    let date = format!("{y:04}-{m:02}-{d:02}");
    let canonical = format!(
        "POST\n/\n\ncontent-type:application/json; charset=utf-8\nhost:{}\n\ncontent-type;host\n{}",
        s.host,
        sha256_hex(s.payload)
    );
    let scope = format!("{date}/{}/tc3_request", s.service);
    let to_sign = format!(
        "TC3-HMAC-SHA256\n{}\n{scope}\n{}",
        s.timestamp,
        sha256_hex(&canonical)
    );
    let key = hmac(
        &hmac(
            &hmac(format!("TC3{}", s.secret_key).as_bytes(), &date),
            s.service,
        ),
        "tc3_request",
    );
    let signature = hex::encode(hmac(&key, &to_sign));
    let mut h = BTreeMap::new();
    h.insert(
        "authorization".into(),
        format!("TC3-HMAC-SHA256 Credential={}/{scope}, SignedHeaders=content-type;host, Signature={signature}", s.secret_id),
    );
    h.insert(
        "content-type".into(),
        "application/json; charset=utf-8".into(),
    );
    h.insert("host".into(), s.host.into());
    h.insert("x-tc-action".into(), s.action.into());
    h.insert("x-tc-timestamp".into(), s.timestamp.to_string());
    h.insert("x-tc-version".into(), s.version.into());
    if let Some(r) = s.region {
        h.insert("x-tc-region".into(), r.into());
    }
    h
}

#[derive(Clone, Copy)]
pub struct Cred<'a> {
    pub secret_id: &'a str,
    pub secret_key: &'a str,
}

pub struct Api<'a> {
    pub service: &'a str,
    pub version: &'a str,
    pub region: Option<&'a str>,
}

/// Returns the `Response` object. Errors on transport failure, a missing `Response`, or an API `Error`.
pub fn call(
    http: &dyn Http,
    cred: Cred,
    api: &Api,
    action: &str,
    params: &Value,
    now_ms: i64,
) -> Result<Value, String> {
    if cred.secret_id.is_empty() || cred.secret_key.is_empty() {
        return Err("missing credentials".into());
    }
    let host = format!("{}.tencentcloudapi.com", api.service);
    let payload = params.to_string();
    let headers = sign_request(&Sign {
        secret_id: cred.secret_id,
        secret_key: cred.secret_key,
        service: api.service,
        host: &host,
        action,
        version: api.version,
        payload: &payload,
        timestamp: now_ms.div_euclid(1000),
        region: api.region,
    });
    let mut req = Request::post(format!("https://{host}"), payload);
    req.headers = headers;
    let res = http
        .send(req)
        .map_err(|e| format!("{}:{action} transport error ({e})", api.service))?;
    let body = res.json().unwrap_or(Value::Null);
    let r = body
        .get("Response")
        .filter(|r| r.is_object())
        .ok_or_else(|| {
            format!(
                "{}:{action} returned no Response (HTTP {})",
                api.service, res.status
            )
        })?;
    if let Some(e) = r.get("Error") {
        return Err(format!(
            "{}:{action} {}",
            api.service,
            e.get("Code")
                .and_then(Value::as_str)
                .unwrap_or("UnknownError")
        ));
    }
    Ok(r.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sign(region: Option<&str>) -> BTreeMap<String, String> {
        sign_request(&Sign {
            secret_id: "IKIDabc",
            secret_key: "SECRETKEY123",
            service: "teo",
            host: "teo.tencentcloudapi.com",
            action: "DescribePlans",
            version: "2022-09-01",
            payload: r#"{"Limit":100}"#,
            timestamp: 1_795_000_000,
            region,
        })
    }

    #[test]
    fn matches_the_reference_signature_from_the_former_js_signer() {
        let h = sign(Some("ap-singapore"));
        assert_eq!(
            h["authorization"],
            "TC3-HMAC-SHA256 Credential=IKIDabc/2026-11-18/teo/tc3_request, SignedHeaders=content-type;host, Signature=57b70f4e2bb4812b7f7130bc1e00f257b8ac84583c3d12792783722862054bd5"
        );
        assert_eq!(h["x-tc-region"], "ap-singapore");
        assert_eq!(h["x-tc-timestamp"], "1795000000");
    }

    #[test]
    fn deterministic_and_never_embeds_the_secret() {
        assert_eq!(sign(None), sign(None));
        assert!(!sign(None).contains_key("x-tc-region"));
        assert!(!format!("{:?}", sign(None)).contains("SECRETKEY123"));
    }
}
