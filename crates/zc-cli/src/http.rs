//! Minimal HTTP transport behind a trait, so every networked command is unit-tested with a fake.

use std::collections::BTreeMap;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct Request {
    pub method: &'static str,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub body: Option<String>,
    pub timeout: Duration,
}

impl Request {
    pub fn get(url: impl Into<String>) -> Self {
        Self {
            method: "GET",
            url: url.into(),
            headers: BTreeMap::new(),
            body: None,
            timeout: Duration::from_secs(20),
        }
    }
    pub fn post(url: impl Into<String>, body: impl Into<String>) -> Self {
        Self {
            method: "POST",
            body: Some(body.into()),
            ..Self::get(url)
        }
    }
    pub fn header(mut self, k: &str, v: impl Into<String>) -> Self {
        self.headers.insert(k.to_ascii_lowercase(), v.into());
        self
    }
    pub fn timeout(mut self, d: Duration) -> Self {
        self.timeout = d;
        self
    }
}

#[derive(Debug, Clone, Default)]
pub struct Response {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: String,
}

impl Response {
    pub fn json(&self) -> Option<serde_json::Value> {
        serde_json::from_str(&self.body).ok()
    }
    pub fn header(&self, k: &str) -> Option<&str> {
        self.headers
            .get(&k.to_ascii_lowercase())
            .map(String::as_str)
    }
}

pub trait Http {
    /// Transport errors (DNS, TLS, timeout) are `Err`; any HTTP status is `Ok`.
    fn send(&self, req: Request) -> Result<Response, String>;
}

pub struct Ureq {
    agent: ureq::Agent,
}

impl Default for Ureq {
    fn default() -> Self {
        Self {
            agent: ureq::AgentBuilder::new()
                .user_agent("zero-cost-preflight/1.0")
                .redirects(5)
                .build(),
        }
    }
}

impl Http for Ureq {
    fn send(&self, req: Request) -> Result<Response, String> {
        let mut r = self
            .agent
            .request(req.method, &req.url)
            .timeout(req.timeout);
        for (k, v) in &req.headers {
            r = r.set(k, v);
        }
        let res = match req.body {
            Some(b) => r.send_string(&b),
            None => r.call(),
        };
        let res = match res {
            Ok(res) => res,
            Err(ureq::Error::Status(_, res)) => res,
            Err(ureq::Error::Transport(t)) => return Err(t.to_string()),
        };
        let status = res.status();
        let headers = res
            .headers_names()
            .into_iter()
            .filter_map(|n| {
                res.header(&n)
                    .map(|v| (n.to_ascii_lowercase(), v.to_owned()))
            })
            .collect();
        let body = res.into_string().map_err(|e| e.to_string())?;
        Ok(Response {
            status,
            headers,
            body,
        })
    }
}

#[cfg(test)]
pub mod fake {
    use super::*;
    use std::cell::RefCell;

    /// Closure-backed transport that records every request.
    pub struct Fake<F: Fn(&Request) -> Result<Response, String>> {
        pub handler: F,
        pub seen: RefCell<Vec<Request>>,
    }

    impl<F: Fn(&Request) -> Result<Response, String>> Fake<F> {
        pub fn new(handler: F) -> Self {
            Self {
                handler,
                seen: RefCell::new(vec![]),
            }
        }
    }

    impl<F: Fn(&Request) -> Result<Response, String>> Http for Fake<F> {
        fn send(&self, req: Request) -> Result<Response, String> {
            let r = (self.handler)(&req);
            self.seen.borrow_mut().push(req);
            r
        }
    }

    pub fn ok(status: u16, body: impl Into<String>) -> Result<Response, String> {
        Ok(Response {
            status,
            headers: BTreeMap::new(),
            body: body.into(),
        })
    }
}
