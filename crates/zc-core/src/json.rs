//! Small helpers that reproduce the JavaScript checks the policy relies on
//! (`=== true`, `typeof x === 'number'`, `Number.isInteger`, optional chaining).

use serde_json::Value;

/// `v?.a?.b?.c` — missing keys and non-objects yield `None`.
pub fn at<'a>(v: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut cur = v;
    for k in path {
        cur = cur.as_object()?.get(*k)?;
    }
    Some(cur)
}

pub fn is_true(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Bool(true)))
}

pub fn is_false(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Bool(false)))
}

pub fn is_bool(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Bool(_)))
}

pub fn str_of(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str)
}

pub fn eq_str(v: Option<&Value>, s: &str) -> bool {
    str_of(v) == Some(s)
}

/// `typeof v === 'number'` (JSON numbers are always finite).
pub fn num(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64)
}

/// `Number.isInteger(v)`: also true for `5.0`, like JavaScript.
pub fn int(v: Option<&Value>) -> Option<i64> {
    let v = v?;
    if let Some(i) = v.as_i64() {
        return Some(i);
    }
    if let Some(u) = v.as_u64() {
        return i64::try_from(u).ok();
    }
    let f = v.as_f64()?;
    (f.fract() == 0.0 && f.abs() < 9.007_199_254_740_992e15).then_some(f as i64)
}

/// Strict equality against a number (`x === 0`).
pub fn num_eq(v: Option<&Value>, n: f64) -> bool {
    num(v) == Some(n)
}

pub fn arr(v: Option<&Value>) -> Option<&Vec<Value>> {
    v.and_then(Value::as_array)
}

/// `Array.isArray(a) && a.includes(s)` for string arrays.
pub fn arr_has_str(v: Option<&Value>, s: &str) -> bool {
    arr(v).is_some_and(|a| a.iter().any(|x| x.as_str() == Some(s)))
}

/// `Number.isFinite(t)` for a usage count reported by an upstream.
pub fn finite_num(v: Option<&Value>) -> Option<f64> {
    num(v).filter(|f| f.is_finite())
}

/// Lowercase-hex check used for token hashes and screenshot hashes.
pub fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// JavaScript truthiness (`if (x)`), for `Option<&Value>`.
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}
