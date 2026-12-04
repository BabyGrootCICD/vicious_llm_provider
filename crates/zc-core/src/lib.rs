//! Zero-cost gateway decision logic. Everything here is pure and deterministic: no I/O, and
//! the clock is always passed in (`now` = Unix milliseconds). Default is DENY.
//!
//! The same crate runs natively (the `zc` CLI) and as WebAssembly inside the Makers Cloud
//! Functions (`zc-wasm`), so the gateway and the tooling cannot disagree about a decision.

pub mod auth;
pub mod budget;
pub mod classify;
pub mod free_tier;
pub mod json;
pub mod policy;
pub mod routes;
#[cfg(any(test, feature = "testkit"))]
pub mod testkit;
pub mod time;
pub mod validate;

pub use serde_json::{Value, json};
