//! `zc`: tooling for the zero-cost gateway. Replaces the former Node scripts
//! (preflight.js, cost-guard.js, smoke.js, build-makers.js) and the inline `node -e` helpers.
//! Run `zc help` for the command list.

mod build;
mod cost_guard;
mod http;
mod preflight;
mod smoke;
mod tencent;
mod util;

use cost_guard::Env;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

const HELP: &str = "\
zc - zero-cost gateway tooling (Rust)

  zc preflight [--online] [--terraform] [--evidence PATH]   deployment gate (exit 1 unless every check passes)
  zc guard [--json] [--kill]          cost guard: free plan, auto-renew off, month-to-date spend 0 (auditor key)
                                      --kill: on FAIL delete the Makers project (deployer key); exit 2/3
  zc emergency-stop                   delete the Makers project now (deployer key)
  zc smoke --base URL --mode safe|probe|live   post-deploy smoke test (token: $GATEWAY_TOKEN or .ignore/gateway-client-token)
  zc build [--out DIR] [--evidence PATH] [--no-install] [--no-cargo]   stage build/makers (wasm + tsc + vendored Blob SDK)
  zc build-wasm                       cargo build the wasm core and embed it in src/core.wasm.generated.ts
  zc embed-wasm                       embed an already-built wasm core
  zc evidence-check [PATH]            deploy-time evidence checklist
  zc set-live TFVARS true|false       set tencent_live in terraform.tfvars
  zc deployment-ids                   (stdin: scripts/iac.sh status) one id per line
  zc preview-state BEFORE_FILE        (stdin: scripts/iac.sh status) WAIT | FAILED <s> | URL <url>
  zc json-min FILE                    validate + minify a JSON file to stdout
  zc json-get KEY                     (stdin: JSON object) print a top-level value
  zc version-at-least HAVE WANT       exit 0 if HAVE >= WANT

Root: --root DIR, $ZC_ROOT, or the nearest parent with edgeone.json + Cargo.toml.";

struct Args(Vec<String>);

impl Args {
    fn flag(&mut self, f: &str) -> bool {
        let before = self.0.len();
        self.0.retain(|a| a != f);
        before != self.0.len()
    }
    fn opt(&mut self, f: &str) -> Option<String> {
        let i = self.0.iter().position(|a| a == f)?;
        if i + 1 >= self.0.len() {
            return None;
        }
        let v = self.0.remove(i + 1);
        self.0.remove(i);
        Some(v)
    }
    fn pos(&self, i: usize) -> Option<&str> {
        self.0.get(i).map(String::as_str)
    }
}

fn find_root(explicit: Option<String>) -> Result<PathBuf, String> {
    if let Some(r) = explicit
        .or_else(|| std::env::var("ZC_ROOT").ok())
        .filter(|r| !r.is_empty())
    {
        return Ok(PathBuf::from(r));
    }
    let mut dir = std::env::current_dir().map_err(|e| e.to_string())?;
    loop {
        if dir.join("edgeone.json").is_file() && dir.join("Cargo.toml").is_file() {
            return Ok(dir);
        }
        if !dir.pop() {
            return Err("repository root not found (run inside the repo or pass --root)".into());
        }
    }
}

fn process_env() -> Env {
    std::env::vars().collect()
}

fn stdin_string() -> String {
    let mut s = String::new();
    let _ = std::io::stdin().read_to_string(&mut s);
    s
}

/// Relative paths are resolved against the current directory (like the former Node scripts).
fn abs(_root: &Path, p: &str) -> PathBuf {
    std::path::absolute(p).unwrap_or_else(|_| PathBuf::from(p))
}

fn exit(ok: bool) -> ExitCode {
    if ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn main() -> ExitCode {
    let mut args = Args(std::env::args().skip(1).collect());
    let root_opt = args.opt("--root");
    let cmd = if args.0.is_empty() {
        "help".to_owned()
    } else {
        args.0.remove(0)
    };
    match run(&cmd, &mut args, root_opt) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("BLOCKED: {e}");
            ExitCode::FAILURE
        }
    }
}

fn run(cmd: &str, args: &mut Args, root_opt: Option<String>) -> Result<ExitCode, String> {
    let http = http::Ureq::default();
    let now = build::now_ms();
    match cmd {
        "help" | "--help" | "-h" => {
            println!("{HELP}");
            Ok(ExitCode::SUCCESS)
        }
        "preflight" => {
            let root = find_root(root_opt)?;
            let online = args.flag("--online");
            let terraform = args.flag("--terraform");
            let ev = args.opt("--evidence").map(|p| abs(&root, &p));
            let env = process_env();
            let report = preflight::run_preflight(&preflight::Options {
                root: &root,
                evidence_path: ev.as_deref(),
                online,
                now,
                env: &env,
                http: &http,
            });
            if terraform {
                // Always exit 0 with string values: Terraform turns ok != "true" into a failing precondition.
                let out = match &report {
                    Ok(r) => preflight::terraform_output(r),
                    Err(e) => {
                        serde_json::json!({ "ok": "false", "failed": format!("preflight error: {e}") })
                    }
                };
                print!("{out}");
                return Ok(ExitCode::SUCCESS);
            }
            let report = report?;
            preflight::print_report(&report);
            Ok(exit(report.ok))
        }
        "guard" => {
            let env = process_env();
            let v = cost_guard::run_cost_guard(&http, &env, now);
            if args.flag("--json") {
                println!("{}", v.to_json());
            } else {
                println!(
                    "{}",
                    if v.ok {
                        "COST GUARD PASS: free plan only, auto-renew off, month-to-date spend 0"
                    } else {
                        "COST GUARD FAIL"
                    }
                );
                for p in &v.problems {
                    println!("  - {p}");
                }
            }
            if !v.ok && args.flag("--kill") {
                return Ok(match cost_guard::emergency_stop(&http, &env, now) {
                    Ok(ids) => {
                        println!(
                            "EMERGENCY STOP: deleted Makers project(s) {}",
                            if ids.is_empty() {
                                "(none found)".into()
                            } else {
                                ids.join(", ")
                            }
                        );
                        ExitCode::from(2)
                    }
                    Err(e) => {
                        println!("EMERGENCY STOP FAILED: {e}");
                        ExitCode::from(3)
                    }
                });
            }
            Ok(exit(v.ok))
        }
        "emergency-stop" => {
            let ids = cost_guard::emergency_stop(&http, &process_env(), now)?;
            println!(
                "deleted {}",
                if ids.is_empty() {
                    "(none found)".into()
                } else {
                    ids.join(", ")
                }
            );
            Ok(ExitCode::SUCCESS)
        }
        "smoke" => {
            let root = find_root(root_opt).ok();
            let base = args
                .opt("--base")
                .or_else(|| std::env::var("GATEWAY_BASE_URL").ok())
                .unwrap_or_default();
            let mode = args.opt("--mode").unwrap_or_else(|| "safe".into());
            let token = std::env::var("GATEWAY_TOKEN")
                .ok()
                .filter(|t| !t.is_empty())
                .or_else(|| {
                    root.and_then(|r| {
                        std::fs::read_to_string(r.join(".ignore/gateway-client-token")).ok()
                    })
                    .map(|t| t.trim().to_owned())
                })
                .filter(|t| !t.is_empty())
                .ok_or("no client token ($GATEWAY_TOKEN or .ignore/gateway-client-token)")?;
            let s = smoke::Smoke {
                base: &base,
                mode: &mode,
                token: &token,
                health_retries: 12,
                retry_delay: Duration::from_secs(5),
            };
            Ok(exit(smoke::smoke(&s, &http, &mut |l| println!("{l}"))?))
        }
        "build" => {
            let root = find_root(root_opt)?;
            let out = args
                .opt("--out")
                .map(|p| abs(&root, &p))
                .unwrap_or_else(|| root.join("build/makers"));
            let ev = args
                .opt("--evidence")
                .map(|p| abs(&root, &p))
                .unwrap_or_else(|| root.join("config/provider-evidence.json"));
            let o = build::BuildOptions {
                root: &root,
                out: &out,
                evidence_path: &ev,
                cargo: !args.flag("--no-cargo"),
                install: !args.flag("--no-install"),
            };
            let bundled = build::build_artifact(&o)?;
            println!(
                "Artifact staged at {} (evidence bundled: {bundled})",
                out.strip_prefix(&root).unwrap_or(&out).display()
            );
            Ok(ExitCode::SUCCESS)
        }
        "build-wasm" | "embed-wasm" => {
            let root = find_root(root_opt)?;
            let wasm = if cmd == "build-wasm" {
                build::build_wasm(&root)?
            } else {
                root.join(build::WASM_REL)
            };
            let n = build::embed_wasm(&root, &wasm)?;
            println!("embedded {n} bytes of wasm core into {}", build::EMBED_REL);
            Ok(ExitCode::SUCCESS)
        }
        "evidence-check" => {
            let root = find_root(root_opt)?;
            let p = args
                .pos(0)
                .map(|p| abs(&root, p))
                .unwrap_or_else(|| root.join("config/provider-evidence.json"));
            let s = std::fs::read_to_string(&p).map_err(|e| format!("{}: {e}", p.display()))?;
            let e: serde_json::Value = serde_json::from_str(&s)
                .map_err(|e| format!("{}: invalid JSON ({e})", p.display()))?;
            let rows = util::evidence_checklist(&e, now);
            for (ok, m) in &rows {
                println!("  {}  {m}", if *ok { "ok      " } else { "MISSING " });
            }
            Ok(exit(rows.iter().all(|(ok, _)| *ok)))
        }
        "set-live" => {
            let (Some(file), Some(v)) = (args.pos(0), args.pos(1)) else {
                return Err("usage: zc set-live TFVARS true|false".into());
            };
            let value = match v {
                "true" => true,
                "false" => false,
                _ => return Err("value must be true or false".into()),
            };
            let s = std::fs::read_to_string(file).map_err(|e| format!("{file}: {e}"))?;
            std::fs::write(file, util::set_live(&s, value)).map_err(|e| e.to_string())?;
            println!("terraform.tfvars: tencent_live = {value}");
            Ok(ExitCode::SUCCESS)
        }
        "deployment-ids" => {
            for id in util::deployment_ids(&stdin_string()) {
                println!("{id}");
            }
            Ok(ExitCode::SUCCESS)
        }
        "preview-state" => {
            let before_file = args.pos(0).ok_or("usage: zc preview-state BEFORE_FILE")?;
            let before = std::fs::read_to_string(before_file)
                .unwrap_or_default()
                .lines()
                .filter(|l| !l.is_empty())
                .map(str::to_owned)
                .collect();
            println!("{}", util::preview_state(&stdin_string(), &before));
            Ok(ExitCode::SUCCESS)
        }
        "json-min" => {
            let f = args.pos(0).ok_or("usage: zc json-min FILE")?;
            let v: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(f).map_err(|e| format!("{f}: {e}"))?)
                    .map_err(|e| format!("{f}: invalid JSON ({e})"))?;
            print!("{v}");
            Ok(ExitCode::SUCCESS)
        }
        "json-get" => {
            let k = args.pos(0).ok_or("usage: zc json-get KEY")?;
            let v: serde_json::Value = serde_json::from_str(&stdin_string())
                .map_err(|e| format!("stdin: invalid JSON ({e})"))?;
            match v.get(k) {
                Some(serde_json::Value::String(s)) => println!("{s}"),
                Some(other) => println!("{other}"),
                None => return Ok(ExitCode::FAILURE),
            }
            Ok(ExitCode::SUCCESS)
        }
        "version-at-least" => {
            let (Some(h), Some(w)) = (args.pos(0), args.pos(1)) else {
                return Err("usage: zc version-at-least HAVE WANT".into());
            };
            Ok(exit(util::version_at_least(h, w)))
        }
        other => Err(format!("unknown command: {other} (see: zc help)")),
    }
}
