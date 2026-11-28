#!/usr/bin/env bash
# End-to-end deploy of the gateway with @makers/deepseek-v4-flash, in zero-cost stages.
# Every cloud write still goes through scripts/iac.sh (tests + OPA/Conftest + preflight + cost guard),
# and every Terraform apply still asks you to type "yes".
#
#   scripts/deploy.sh check        # what is still missing (no cloud calls)
#   scripts/deploy.sh guardrails   # once, root key: restricted deployer/auditor users + spend alert
#   scripts/deploy.sh safe         # deploy preview with TENCENT_LIVE=0, smoke: chat must be 503 (0 tokens)
#   scripts/deploy.sh live         # TENCENT_LIVE=1, redeploy preview, smoke: ONE 16-token chat + stream
#                                  #   (auto-rollback to TENCENT_LIVE=0 if the smoke test fails)
#   scripts/deploy.sh all          # check -> guardrails (if needed) -> safe -> live
#   CONFIRM_ZERO_COST=yes scripts/deploy.sh production
#   scripts/deploy.sh rollback     # TENCENT_LIVE=0 + redeploy preview (model calls stop)
#   scripts/deploy.sh stop         # delete the Makers project now (scripts/iac.sh emergency-stop)
#   scripts/deploy.sh ci preview|production [safe|probe|live]   # GitHub Actions (no prompts)
#
# GATEWAY_BASE_URL=https://... overrides the auto-detected preview URL for the smoke tests.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IAC="$ROOT/scripts/iac.sh"
TFVARS="$ROOT/infra/terraform/tencent/terraform.tfvars"
EVIDENCE="$ROOT/config/provider-evidence.json"
die() { echo "BLOCKED: $*" >&2; exit 1; }
say() { printf '\n=== %s\n' "$*"; }

check() {
  local missing=0
  miss() { echo "  MISSING  $*"; missing=1; }
  ok() { echo "  ok       $*"; }
  say "prerequisites"
  for t in node terraform opa conftest; do command -v "$t" >/dev/null && ok "$t" || miss "$t (brew install $t)"; done
  if command -v terraform >/dev/null; then
    local v; v="$(terraform version -json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).terraform_version))')"
    node -e 'const [a,b]=process.argv[1].split(".").map(Number);process.exit(a>1||(a===1&&b>=16)?0:1)' "$v" && ok "terraform $v >= 1.16" || miss "terraform >= 1.16 for actions (have $v)"
  fi
  [[ -f "$TFVARS" ]] && ok "terraform.tfvars" || miss "infra/terraform/tencent/terraform.tfvars"
  [[ -f "$ROOT/.ignore/gateway-client-token" || -n "${GATEWAY_TOKEN:-}" ]] && ok "client token" || miss ".ignore/gateway-client-token (or GATEWAY_TOKEN)"
  [[ -n "${TF_VAR_ai_gateway_api_key:-}" ]] || grep -qE '^(permenent_key|MAKERS_MODELS_KEY)=' "$ROOT/local.env" 2>/dev/null && ok "Makers Models key" || miss "Makers Models key (permenent_key=... in local.env, or TF_VAR_ai_gateway_api_key)"
  say "account / evidence"
  if [[ -f "$EVIDENCE" ]]; then
    node -e '
      const e = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).tencent ?? {};
      const out = [];
      const age = (t) => (Date.now() - Date.parse(t)) / 864e5;
      out.push([e.plan === "free", "evidence: plan free"]);
      out.push([e.auto_renew === false, "evidence: auto_renew false"]);
      out.push([age(e.verified_at) <= 7, `evidence: verified_at fresh (${e.verified_at})`]);
      out.push([e.payment_method_bound === true, "evidence: payment_method_bound true (card bound -> Tencent write APIs unlock)"]);
      const c = e.payment_card ?? {};
      out.push([["virtual","prepaid"].includes(c.type) && c.spend_limit_usd <= 5 && c.auto_top_up === false && age(c.verified_at) <= 7,
        "evidence: payment_card virtual/prepaid, limit <= 5 USD, no auto top-up, fresh"]);
      out.push([e.auto_payment === false, "evidence: auto_payment false (Billing Center -> Account Info -> Auto Payment OFF)"]);
      for (const [ok, m] of out) console.log(ok ? `  ok       ${m}` : `  MISSING  ${m}`);
      process.exit(out.every(([ok]) => ok) ? 0 : 1);' "$EVIDENCE" || missing=1
  else miss "config/provider-evidence.json"; fi
  [[ -f "$ROOT/.ignore/deployer.env" ]] && ok "deployer key (.ignore/deployer.env)" || echo "  todo     deployer/auditor keys -> scripts/deploy.sh guardrails"
  [[ $missing == 0 ]] || { echo; die "fix the MISSING items above first (docs/REGISTRATION.md)"; }
  echo; echo "check passed"
}

set_live() { # true|false -> terraform.tfvars tencent_live
  node -e '
    const fs = require("fs"), f = process.argv[1], v = process.argv[2];
    let s = fs.readFileSync(f, "utf8");
    s = /^\s*tencent_live\s*=/m.test(s) ? s.replace(/^\s*tencent_live\s*=.*$/m, `tencent_live = ${v}`) : s + `\ntencent_live = ${v}\n`;
    fs.writeFileSync(f, s);' "$TFVARS" "$1"
  echo "terraform.tfvars: tencent_live = $1"
}

deployment_ids() { "$IAC" status 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{for(const d of JSON.parse(s))console.log(d.id)}catch{}})' || true; }

wait_preview_url() { # prior-ids-file -> prints preview URL of the new deployment
  local before="$1"
  for _ in $(seq 1 40); do
    local out; out="$("$IAC" status 2>/dev/null || true)"
    local res; res="$(BEFORE="$before" node -e '
      const before = new Set(require("fs").readFileSync(process.env.BEFORE, "utf8").split("\n").filter(Boolean));
      let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
        let list = []; try { list = JSON.parse(s); } catch {}
        const d = list.find(x => !before.has(x.id) && /preview/i.test(x.env ?? ""));
        if (!d) return console.log("WAIT");
        if (/fail|error|cancel/i.test(d.status ?? "")) return console.log(`FAILED ${d.status}`);
        if (d.preview_url && /succ|success|deployed|online|ready|finish|done/i.test(d.status ?? "")) return console.log(`URL ${d.preview_url}`);
        console.log("WAIT");
      });' <<<"$out")"
    case "$res" in
      URL\ *) local u="${res#URL }"; [[ "$u" == http* ]] || u="https://$u"; printf '%s' "$u"; return 0 ;;
      FAILED\ *) die "deployment ${res#FAILED } (see the Makers console deployment log)" ;;
    esac
    sleep 15
  done
  die "deployment did not finish within 10 min; check 'scripts/iac.sh status', then rerun the smoke test with GATEWAY_BASE_URL=..."
}

deploy_and_smoke() { # mode
  # (no RETURN trap: it is global in bash and fired later in other functions where $ids is unset)
  local mode="$1" ids rc=0; ids="$(mktemp)"
  deployment_ids > "$ids"
  "$IAC" deploy-preview
  local url="${GATEWAY_BASE_URL:-}"
  [[ -n "$url" ]] || { echo "waiting for the preview deployment..."; url="$(wait_preview_url "$ids")"; }
  rm -f "$ids"
  echo "preview: $url"
  node "$ROOT/scripts/smoke.js" --base "$url" --mode "$mode" || rc=$?
  return $rc
}

guardrails() {
  if [[ -f "$ROOT/.ignore/deployer.env" && -f "$ROOT/.ignore/auditor.env" ]]; then echo "guardrails already applied (.ignore/deployer.env present)"; return 0; fi
  say "guardrails (root key, once)"
  "$IAC" guardrails-init
  "$IAC" guardrails-apply
}

safe() {
  say "cost guard"
  "$IAC" guard
  [[ -d "$ROOT/infra/terraform/tencent/.terraform" ]] || "$IAC" init
  say "SAFE stage: deploy with TENCENT_LIVE=0 (no model calls possible)"
  set_live false
  deploy_and_smoke safe
}

rollback() {
  say "rollback: TENCENT_LIVE=0"
  set_live false
  "$IAC" deploy-preview
  echo "Preview no longer calls the model. If production was deployed, also run: CONFIRM_ZERO_COST=yes scripts/deploy.sh production"
}

live() {
  say "LIVE stage: TENCENT_LIVE=1 with @makers/deepseek-v4-flash (spends ~100 tokens of the 500k free quota)"
  set_live true
  if ! deploy_and_smoke live; then
    echo "live smoke test FAILED -> rolling back" >&2
    rollback
    exit 1
  fi
  cat <<EOF

LIVE on preview. Before production:
  - Makers console -> Models -> usage: the token delta must match the 'usage' printed above.
  - scripts/iac.sh guard must still print COST GUARD PASS.
Then: CONFIRM_ZERO_COST=yes scripts/deploy.sh production
EOF
}

production() {
  [[ "${CONFIRM_ZERO_COST:-}" == "yes" ]] || die "set CONFIRM_ZERO_COST=yes after the live preview passed and docs/RELEASE_GATES.md is complete"
  say "production"
  "$IAC" deploy-production
  local domain; domain="$(terraform -chdir="$ROOT/infra/terraform/tencent" output -raw preset_domain 2>/dev/null || true)"
  if [[ -n "$domain" ]]; then
    echo "Gateway: https://$domain/v1   (model: deepseek-v4-flash, token: .ignore/gateway-client-token)"
    echo "Smoke it once it is live:  node scripts/smoke.js --base https://$domain --mode live"
  fi
}

# Non-interactive (GitHub Actions). tfvars, evidence and secrets are provided by the workflow.
ci() { # preview|production  safe|probe|live
  local target="$1" mode="${2:-probe}"
  export ZC_AUTO_APPROVE=1
  check
  case "$target" in
    preview) deploy_and_smoke "$mode" ;;
    production)
      [[ "${CONFIRM_ZERO_COST:-}" == "yes" ]] || die "CONFIRM_ZERO_COST=yes required"
      "$IAC" deploy-production
      local domain; domain="$(terraform -chdir="$ROOT/infra/terraform/tencent" output -raw preset_domain)"
      node "$ROOT/scripts/smoke.js" --base "https://$domain" --mode "$mode" ;;
    *) die "ci target must be preview or production" ;;
  esac
}

case "${1:-help}" in
  check) check ;;
  guardrails) check; guardrails ;;
  safe) check; safe ;;
  live) check; live ;;
  all) check; guardrails; safe; live ;;
  production) check; production ;;
  rollback) rollback ;;
  stop) "$IAC" emergency-stop ;;
  ci) shift; ci "$@" ;;
  *) sed -n '2,17p' "$0"; exit 1 ;;
esac
