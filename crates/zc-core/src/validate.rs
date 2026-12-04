//! Strict validation and normalisation of POST /v1/chat/completions bodies (port of
//! `src/validate.js`). Unknown fields are rejected: an allowlist is the only way to make sure
//! no cost-bearing option (n>1, batch, audio...) slips through to a provider.

use crate::json::{at, int, num};
use serde_json::{Map, Value, json};

const ALLOWED_FIELDS: [&str; 21] = [
    "model",
    "messages",
    "stream",
    "stream_options",
    "max_tokens",
    "max_completion_tokens",
    "temperature",
    "top_p",
    "stop",
    "seed",
    "presence_penalty",
    "frequency_penalty",
    "tools",
    "tool_choice",
    "parallel_tool_calls",
    "response_format",
    "user",
    "n",
    "metadata",
    "store",
    "thinking",
];
/// Client bookkeeping fields some agent SDKs always send; they never reach a provider.
const DROPPED_FIELDS: [&str; 3] = ["user", "metadata", "store"];
const ROLES: [&str; 5] = ["system", "developer", "user", "assistant", "tool"];

#[derive(Debug, Clone, PartialEq)]
pub enum Validated {
    /// Normalised upstream body and the capabilities a route must declare.
    Ok {
        value: Value,
        needs: Vec<&'static str>,
    },
    Err {
        message: String,
        param: Option<String>,
    },
}

impl Validated {
    pub fn to_json(&self) -> Value {
        match self {
            Validated::Ok { value, needs } => json!({ "ok": true, "value": value, "needs": needs }),
            Validated::Err { message, param } => {
                json!({ "ok": false, "status": 400, "code": "invalid_request", "message": message, "param": param })
            }
        }
    }
}

fn fail(message: impl Into<String>, param: Option<&str>) -> Validated {
    Validated::Err {
        message: message.into(),
        param: param.map(str::to_owned),
    }
}

fn valid_content(c: Option<&Value>) -> bool {
    match c {
        Some(Value::Null) | Some(Value::String(_)) => true,
        // Text parts only: image/audio/file parts can be billed differently and are not admitted.
        Some(Value::Array(parts)) => parts.iter().all(|p| {
            p.get("type").and_then(Value::as_str) == Some("text")
                && p.get("text").is_some_and(Value::is_string)
        }),
        _ => false,
    }
}

/// `limits` is `policy.limits`.
pub fn validate_chat_request(body: &Value, limits: &Value) -> Validated {
    let Some(obj) = body.as_object() else {
        return fail("Body must be a JSON object", None);
    };
    if let Some(k) = obj.keys().find(|k| !ALLOWED_FIELDS.contains(&k.as_str())) {
        return fail(format!("Unsupported field: {k}"), Some(k));
    }
    match obj.get("model").and_then(Value::as_str) {
        Some(m) if !m.is_empty() && m.encode_utf16().count() <= 128 => {}
        _ => return fail("model is required", Some("model")),
    }
    let max_messages = int(at(limits, &["max_messages"])).unwrap_or(0);
    let messages = match obj.get("messages").and_then(Value::as_array) {
        Some(m) if !m.is_empty() => m,
        _ => return fail("messages must be a non-empty array", Some("messages")),
    };
    if messages.len() as i64 > max_messages {
        return fail(format!("messages exceeds {max_messages}"), Some("messages"));
    }
    for (i, m) in messages.iter().enumerate() {
        let role_ok = m
            .get("role")
            .and_then(Value::as_str)
            .is_some_and(|r| ROLES.contains(&r));
        if !m.is_object() || !role_ok {
            return fail(format!("messages[{i}].role is invalid"), Some("messages"));
        }
        if !valid_content(m.get("content")) {
            return fail(
                format!("messages[{i}].content must be text"),
                Some("messages"),
            );
        }
        let content_null = m.get("content").is_some_and(Value::is_null);
        let assistant_tools = m.get("role").and_then(Value::as_str) == Some("assistant")
            && m.get("tool_calls").is_some_and(Value::is_array);
        if content_null && !assistant_tools {
            return fail(
                format!("messages[{i}].content is required"),
                Some("messages"),
            );
        }
    }
    if let Some(n) = obj.get("n")
        && num(Some(n)) != Some(1.0)
    {
        return fail("Only n=1 is supported", Some("n"));
    }
    if obj.get("stream").is_some_and(|s| !s.is_boolean()) {
        return fail("stream must be boolean", Some("stream"));
    }

    // `null` means "use the default" (some SDKs always send it); the old JS rejected it.
    let max_out_v = obj
        .get("max_completion_tokens")
        .filter(|v| !v.is_null())
        .or_else(|| obj.get("max_tokens").filter(|v| !v.is_null()));
    let max_out = match max_out_v {
        None => None,
        Some(v) => match int(Some(v)) {
            Some(n) if n > 0 => Some(n),
            _ => return fail("max_tokens must be a positive integer", Some("max_tokens")),
        },
    };
    // Agents routinely ask for 8k-32k output tokens: clamp (cost stays bounded) instead of rejecting.

    if let Some(t) = obj.get("thinking")
        && !matches!(
            t.get("type").and_then(Value::as_str),
            Some("enabled" | "disabled")
        )
    {
        return fail(
            "thinking.type must be enabled or disabled",
            Some("thinking"),
        );
    }

    let mut needs = Vec::new();
    if obj.get("stream") == Some(&Value::Bool(true)) {
        needs.push("stream");
    }
    if let Some(tools) = obj.get("tools") {
        let Some(list) = tools.as_array().filter(|t| t.len() <= 32) else {
            return fail(
                "tools must be an array of at most 32 functions",
                Some("tools"),
            );
        };
        let functions = list.iter().all(|t| {
            t.get("type").and_then(Value::as_str) == Some("function")
                && t.get("function")
                    .and_then(|f| f.get("name"))
                    .is_some_and(Value::is_string)
        });
        if !functions {
            return fail("Only function tools are supported", Some("tools"));
        }
        if !list.is_empty() {
            needs.push("tools");
        }
    }
    if let Some(rf) = obj.get("response_format") {
        let t = rf.get("type").and_then(Value::as_str);
        if !matches!(t, Some("text" | "json_object" | "json_schema")) {
            return fail("response_format.type is invalid", Some("response_format"));
        }
        if t != Some("text") {
            needs.push("json");
        }
    }

    // Normalised upstream body: bounded output, usage reporting on streams, no end-user identifier.
    let mut value: Map<String, Value> = obj.clone();
    for f in DROPPED_FIELDS {
        value.remove(f);
    }
    value.remove("n");
    value.remove("max_completion_tokens");
    let limit = int(at(limits, &["max_output_tokens"])).unwrap_or(0);
    value.insert(
        "max_tokens".into(),
        json!(max_out.unwrap_or(limit).min(limit)),
    );
    // Reasoning is OFF unless the client asks for it: DeepSeek V4 otherwise spends hidden reasoning
    // tokens (and a larger prompt template) on every call, out of the same free quota.
    if !value.contains_key("thinking") {
        let enabled = at(limits, &["default_thinking"]).and_then(Value::as_str) == Some("enabled");
        value.insert(
            "thinking".into(),
            json!({ "type": if enabled { "enabled" } else { "disabled" } }),
        );
    }
    if value.get("stream").is_some_and(|s| s == &Value::Bool(true)) {
        value.insert("stream_options".into(), json!({ "include_usage": true }));
    } else {
        value.remove("stream_options");
    }
    Validated::Ok {
        value: Value::Object(value),
        needs,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::base_policy;

    fn limits() -> Value {
        base_policy()["limits"].clone()
    }
    fn msg() -> Value {
        json!([{ "role": "user", "content": "x" }])
    }
    fn ok(v: Validated) -> (Value, Vec<&'static str>) {
        match v {
            Validated::Ok { value, needs } => (value, needs),
            Validated::Err { message, .. } => panic!("unexpected error: {message}"),
        }
    }
    fn err(v: Validated) -> String {
        match v {
            Validated::Err { message, .. } => message,
            Validated::Ok { .. } => panic!("expected an error"),
        }
    }

    #[test]
    fn normalises_defaults() {
        let (v, needs) = ok(validate_chat_request(
            &json!({ "model": "m", "messages": msg(), "user": "u", "n": 1 }),
            &limits(),
        ));
        assert_eq!(v["max_tokens"], json!(2048));
        assert!(v.get("user").is_none() && v.get("n").is_none());
        assert_eq!(v["thinking"], json!({ "type": "disabled" }));
        assert!(needs.is_empty());
    }

    #[test]
    fn agent_style_requests_are_clamped_and_cleaned() {
        let body = json!({ "model": "m", "messages": msg(), "max_tokens": 32000, "metadata": { "a": 1 }, "store": false });
        let (v, _) = ok(validate_chat_request(&body, &limits()));
        assert_eq!(v["max_tokens"], json!(2048));
        assert!(v.get("metadata").is_none() && v.get("store").is_none());
        let (v, _) = ok(validate_chat_request(
            &json!({ "model": "m", "messages": msg(), "max_completion_tokens": 100 }),
            &limits(),
        ));
        assert_eq!(v["max_tokens"], json!(100));
        assert!(v.get("max_completion_tokens").is_none());
    }

    #[test]
    fn thinking_default_opt_in_and_reject() {
        let l = limits();
        assert_eq!(
            ok(validate_chat_request(
                &json!({ "model": "m", "messages": msg() }),
                &l
            ))
            .0["thinking"],
            json!({ "type": "disabled" })
        );
        let on = json!({ "model": "m", "messages": msg(), "thinking": { "type": "enabled" } });
        assert_eq!(
            ok(validate_chat_request(&on, &l)).0["thinking"],
            json!({ "type": "enabled" })
        );
        let mut l2 = l.clone();
        l2["default_thinking"] = json!("enabled");
        assert_eq!(
            ok(validate_chat_request(
                &json!({ "model": "m", "messages": msg() }),
                &l2
            ))
            .0["thinking"],
            json!({ "type": "enabled" })
        );
        assert!(matches!(
            validate_chat_request(
                &json!({ "model": "m", "messages": msg(), "thinking": { "type": "max" } }),
                &l
            ),
            Validated::Err { .. }
        ));
    }

    #[test]
    fn streams_force_usage_and_declare_needs() {
        let body = json!({ "model": "m", "messages": msg(), "stream": true, "stream_options": { "x": 1 },
                           "tools": [{ "type": "function", "function": { "name": "f" } }], "response_format": { "type": "json_object" } });
        let (v, needs) = ok(validate_chat_request(&body, &limits()));
        assert_eq!(v["stream_options"], json!({ "include_usage": true }));
        assert_eq!(needs, vec!["stream", "tools", "json"]);
        let (v, _) = ok(validate_chat_request(
            &json!({ "model": "m", "messages": msg(), "stream_options": {} }),
            &limits(),
        ));
        assert!(v.get("stream_options").is_none());
    }

    #[test]
    fn rejects_bad_requests() {
        let l = limits();
        let cases = [
            (json!([]), "Body must be a JSON object"),
            (
                json!({ "model": "m", "messages": msg(), "audio": {} }),
                "Unsupported field: audio",
            ),
            (json!({ "messages": msg() }), "model is required"),
            (
                json!({ "model": "x".repeat(129), "messages": msg() }),
                "model is required",
            ),
            (
                json!({ "model": "m", "messages": [] }),
                "messages must be a non-empty array",
            ),
            (
                json!({ "model": "m", "messages": [{ "role": "robot", "content": "x" }] }),
                "messages[0].role is invalid",
            ),
            (
                json!({ "model": "m", "messages": [{ "role": "user", "content": [{ "type": "image_url" }] }] }),
                "messages[0].content must be text",
            ),
            (
                json!({ "model": "m", "messages": [{ "role": "user", "content": 5 }] }),
                "messages[0].content must be text",
            ),
            (
                json!({ "model": "m", "messages": [{ "role": "user" }] }),
                "messages[0].content must be text",
            ),
            (
                json!({ "model": "m", "messages": [{ "role": "user", "content": null }] }),
                "messages[0].content is required",
            ),
            (
                json!({ "model": "m", "messages": msg(), "n": 2 }),
                "Only n=1 is supported",
            ),
            (
                json!({ "model": "m", "messages": msg(), "stream": "yes" }),
                "stream must be boolean",
            ),
            (
                json!({ "model": "m", "messages": msg(), "max_tokens": 0 }),
                "max_tokens must be a positive integer",
            ),
            (
                json!({ "model": "m", "messages": msg(), "max_tokens": 1.5 }),
                "max_tokens must be a positive integer",
            ),
            (
                json!({ "model": "m", "messages": msg(), "tools": [{ "type": "code_interpreter" }] }),
                "Only function tools are supported",
            ),
            (
                json!({ "model": "m", "messages": msg(), "response_format": { "type": "xml" } }),
                "response_format.type is invalid",
            ),
        ];
        for (body, expected) in cases {
            assert_eq!(err(validate_chat_request(&body, &l)), expected);
        }
        let many: Vec<Value> = (0..257)
            .map(|_| json!({ "role": "user", "content": "x" }))
            .collect();
        assert_eq!(
            err(validate_chat_request(
                &json!({ "model": "m", "messages": many }),
                &l
            )),
            "messages exceeds 256"
        );
        let tools: Vec<Value> = (0..33)
            .map(|i| json!({ "type": "function", "function": { "name": format!("f{i}") } }))
            .collect();
        assert_eq!(
            err(validate_chat_request(
                &json!({ "model": "m", "messages": msg(), "tools": tools }),
                &l
            )),
            "tools must be an array of at most 32 functions"
        );
    }

    #[test]
    fn assistant_tool_call_turns_may_have_null_content() {
        let body = json!({ "model": "m", "messages": [
            { "role": "user", "content": "x" },
            { "role": "assistant", "content": null, "tool_calls": [{ "id": "1", "type": "function", "function": { "name": "f", "arguments": "{}" } }] },
            { "role": "tool", "tool_call_id": "1", "content": "ok" }
        ]});
        ok(validate_chat_request(&body, &limits()));
    }
}
