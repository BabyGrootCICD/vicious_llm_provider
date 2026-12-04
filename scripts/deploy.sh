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
ZC="$ROOT/target/release/zc"
ensure_zc() {
  command -v cargo >/dev/null || die "cargo is not installed (https://rustup.rs, then: rustup target add wasm32-unknown-unknown)"
  cargo build --quiet --release -p zc-cli --manifest-path "$ROOT/Cargo.toml" || die "building zc failed"
}

check() {
  local missing=0
  miss() { echo "  MISSING  $*"; missing=1; }
  ok() { echo "  ok       $*"; }
  say "prerequisites"
  for t in node npm cargo terraform opa conftest; do command -v "$t" >/dev/null && ok "$t" || miss "$t (brew install $t; cargo: https://rustup.rs)"; done
  if command -v rustup >/dev/null; then
    rustup target list --installed 2>/dev/null | grep -qx wasm32-unknown-unknown && ok "rust target wasm32-unknown-unknown" || miss "rustup target add wasm32-unknown-unknown"
  fi
  [[ -x "$ROOT/node_modules/typescript/bin/tsc" ]] && ok "typescript (npm ci)" || miss "typescript: run npm ci"
  if command -v terraform >/dev/null; then
    local v; v="$(terraform version -json | "$ZC" json-get terraform_version)"
    "$ZC" version-at-least "$v" 1.16 && ok "terraform $v >= 1.16" || miss "terraform >= 1.16 for actions (have $v)"
  fi
  [[ -f "$TFVARS" ]] && ok "terraform.tfvars" || miss "infra/terraform/tencent/terraform.tfvars"
  [[ -f "$ROOT/.ignore/gateway-client-token" || -n "${GATEWAY_TOKEN:-}" ]] && ok "client token" || miss ".ignore/gateway-client-token (or GATEWAY_TOKEN)"
  [[ -n "${TF_VAR_ai_gateway_api_key:-}" ]] || grep -qE '^(permenent_key|MAKERS_MODELS_KEY)=' "$ROOT/local.env" 2>/dev/null && ok "Makers Models key" || miss "Makers Models key (permenent_key=... in local.env, or TF_VAR_ai_gateway_api_key)"
  say "account / evidence"
  if [[ -f "$EVIDENCE" ]]; then
    "$ZC" evidence-check "$EVIDENCE" | sed 's/^  ok      /  ok      /; s/^  MISSING /  MISSING  /' || missing=1
  else miss "config/provider-evidence.json"; fi
  [[ -f "$ROOT/.ignore/deployer.env" ]] && ok "deployer key (.ignore/deployer.env)" || echo "  todo     deployer/auditor keys -> scripts/deploy.sh guardrails"
  [[ $missing == 0 ]] || { echo; die "fix the MISSING items above first (docs/REGISTRATION.md)"; }
  echo; echo "check passed"
}

set_live() { # true|false -> terraform.tfvars tencent_live
  "$ZC" set-live "$TFVARS" "$1"
}

deployment_ids() { "$IAC" status 2>/dev/null | "$ZC" deployment-ids || true; }

wait_preview_url() { # prior-ids-file -> prints preview URL of the new deployment
  local before="$1"
  for _ in $(seq 1 40); do
    local out; out="$("$IAC" status 2>/dev/null || true)"
    local res; res="$("$ZC" preview-state "$before" <<<"$out")"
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
  "$ZC" smoke --base "$url" --mode "$mode" || rc=$?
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
    echo "Smoke it once it is live:  target/release/zc smoke --base https://$domain --mode live"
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
      "$ZC" smoke --base "https://$domain" --mode "$mode" ;;
    *) die "ci target must be preview or production" ;;
  esac
}

case "${1:-help}" in check|guardrails|safe|live|all|production|rollback|ci) ensure_zc ;; esac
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
