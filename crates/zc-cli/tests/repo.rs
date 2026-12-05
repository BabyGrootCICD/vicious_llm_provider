//! Static repository checks (port of the former tests/iac.test.js): what Terraform may manage,
//! what the guardrails deny, how the shell wrappers gate cloud writes, and that no evidence or
//! JavaScript source is committed.

use std::path::{Path, PathBuf};

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn read(p: &str) -> String {
    std::fs::read_to_string(root().join(p)).unwrap_or_else(|e| panic!("{p}: {e}"))
}

/// All `.tf` files of a stack, with comment lines removed.
fn tf(dir: &str) -> String {
    let mut out = String::new();
    let mut files: Vec<_> = std::fs::read_dir(root().join(dir))
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e == "tf"))
        .collect();
    files.sort();
    for f in files {
        for line in std::fs::read_to_string(f).unwrap().lines() {
            if !line.trim_start().starts_with('#') {
                out.push_str(line);
                out.push('\n');
            }
        }
    }
    out
}

fn resource_types(tf: &str) -> Vec<String> {
    let mut v: Vec<String> = tf
        .lines()
        .filter_map(|l| l.strip_prefix("resource \""))
        .filter_map(|l| l.split('"').next())
        .map(str::to_owned)
        .collect();
    v.sort();
    v.dedup();
    v
}

#[test]
fn terraform_never_manages_zones_plans_or_paid_resources() {
    let t = tf("infra/terraform/tencent");
    assert_eq!(
        resource_types(&t),
        vec![
            "tencentcloud_makers_project",
            "tencentcloud_makers_project_envs",
            "terraform_data"
        ]
    );
    for banned in [
        "tencentcloud_teo_zone",
        "tencentcloud_cos",
        "tencentcloud_instance",
        "_plan\"",
    ] {
        assert!(!t.contains(banned), "{banned}");
    }
    assert!(
        !t.contains("action_trigger"),
        "deployments must only run when invoked explicitly"
    );
    assert!(
        t.contains("dist_type") && t.contains("\"Zip\""),
        "Makers upload must be a Zip (Folder served the zip as one file)"
    );
}

#[test]
fn terraform_gate_runs_the_rust_preflight() {
    let t = tf("infra/terraform/tencent");
    assert!(
        t.contains("target/release/zc")
            && t.contains("\"preflight\"")
            && t.contains("\"--terraform\"")
            && t.contains("\"--online\"")
    );
    assert!(!t.contains("preflight.js"));
}

#[test]
fn guardrails_only_cam_and_budget_and_deny_every_plan_purchase_api() {
    let t = tf("infra/terraform/tencent-guardrails");
    assert_eq!(
        resource_types(&t),
        vec![
            "tencentcloud_billing_budget",
            "tencentcloud_cam_policy",
            "tencentcloud_cam_user",
            "tencentcloud_cam_user_policy_attachment"
        ]
    );
    assert!(
        t.contains("console_login")
            && t.lines()
                .any(|l| l.replace(' ', "").contains("console_login=false"))
    );
    for a in [
        "teo:CreatePlan",
        "teo:CreatePlanForZone",
        "teo:UpgradePlan",
        "teo:RenewPlan",
        "teo:IncreasePlanQuota",
        "teo:ModifyPlan",
        "teo:BindZoneToPlan",
        "teo:CreateZone",
        "cvm:*",
        "cam:*",
    ] {
        assert!(
            t.contains(&format!("\"{a}\"")),
            "deny list must include {a}"
        );
    }
    assert!(t.contains("effect = \"deny\""));
    // The deployer may only use Makers project/deploy APIs plus teo reads.
    let allow = &t[t.find("deployer_actions").unwrap()..t.find("auditor_actions").unwrap()];
    for a in allow
        .split('"')
        .filter(|s| s.contains(':') && !s.contains(' '))
    {
        assert!(
            a.starts_with("makers:") || a.starts_with("teo:Describe"),
            "{a}"
        );
    }
}

#[test]
fn iac_wrapper_gates_every_mutating_command_and_never_uses_root_for_makers() {
    let sh = read("scripts/iac.sh");
    assert!(sh.contains("\n  plan) gate;") && sh.contains("\n  apply) gate;"));
    assert!(sh.contains("deploy() {\n  local env=\"$1\"\n  gate\n"));
    assert!(sh.contains("CONFIRM_ZERO_COST"));
    assert!(sh.contains("use_creds deployer"));
    let after = &sh[sh.find("cmd=").unwrap()..];
    for l in after.lines().filter(|l| l.contains("use_creds root")) {
        // Root is only for the guardrails stack (`gr ...`, $GR_DIR), never the Makers stack ($TF_DIR, `tf ...`).
        assert!(
            !l.contains("$TF_DIR") && !l.contains("; tf ") && !l.contains("deploy"),
            "root key used for the Makers stack: {l}"
        );
    }
    assert!(
        !sh.contains("node scripts/") && !sh.contains("node \"$ROOT/scripts"),
        "iac.sh must call zc, not Node scripts"
    );
}

#[test]
fn deploy_and_secret_scripts_call_zc_not_node() {
    let js = regex::Regex::new(r"\.(m|c)?js\b").unwrap();
    for f in [
        "scripts/deploy.sh",
        "scripts/gh-secrets.sh",
        "scripts/iac.sh",
    ] {
        let s = read(f);
        assert!(
            !s.contains("node -e"),
            "{f} still has an inline node snippet"
        );
        assert!(!js.is_match(&s), "{f} references a .js file");
    }
}

#[test]
fn repo_evidence_placeholder_is_null() {
    let s = read("src/evidence.generated.ts");
    assert!(
        s.contains("const evidence: unknown = null;"),
        "the committed evidence placeholder must stay null"
    );
}

#[test]
fn no_javascript_sources_remain_outside_generated_and_vendored_paths() {
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let p = e.path();
            let name = p.file_name().unwrap().to_string_lossy().into_owned();
            if p.is_dir() {
                if ![
                    "node_modules",
                    "target",
                    "build",
                    ".git",
                    ".terraform",
                    ".ignore",
                    // Cloudflare wrangler's local state/bundles (git-ignored; chat page deploys)
                    ".wrangler",
                ]
                .contains(&name.as_str())
                {
                    walk(&p, out);
                }
            } else if [".js", ".mjs", ".cjs"].iter().any(|x| name.ends_with(x)) {
                out.push(p);
            }
        }
    }
    let mut js = Vec::new();
    walk(&root(), &mut js);
    assert!(js.is_empty(), "JavaScript sources left: {js:?}");
}

#[test]
fn blob_sdk_import_is_a_literal_specifier() {
    // Regression (rust-port preview 2026-11-29): `import(variable)` is invisible to the Makers
    // bundler, the SDK was not shipped, the ledger was null and every chat failed closed.
    let s = read("src/runtime.ts");
    assert!(s.contains("await import('@edgeone/pages-blob')"));
}
