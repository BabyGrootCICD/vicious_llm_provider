#!/usr/bin/env bash
# Zero-cost IaC driver. Three identities, never mixed:
#   root     -> ONLY infra/terraform/tencent-guardrails (creates the two CAM users below + spend alert)
#   deployer -> infra/terraform/tencent (Makers project/env/deploy); explicitly denied all paid APIs
#   auditor  -> read-only cost guard (plans, zones, month-to-date bill)
#
#   scripts/iac.sh guardrails-init | guardrails-plan | guardrails-apply   # root key, once
#   scripts/iac.sh gate                # tests + OPA/Conftest + preflight --online (+ cost guard)
#   scripts/iac.sh init | plan | apply # Makers stack, deployer key, full gate first
#   scripts/iac.sh deploy-preview
#   CONFIRM_ZERO_COST=yes scripts/iac.sh deploy-production
#   scripts/iac.sh guard [--kill]      # cost guard now; --kill deletes the Makers project on FAIL
#   scripts/iac.sh emergency-stop      # delete the Makers project immediately (no gate)
#   scripts/iac.sh status | destroy
#
# Secrets (all git-ignored, mode 600):
#   local.env or .ignore/SecretKey.csv  root key (SecretId/SecretKey), Makers Models key (permenent_key)
#   .ignore/deployer.env, .ignore/auditor.env   written by guardrails-apply
#   .ignore/gateway-client-token                client bearer token (only its SHA-256 is deployed)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TF_DIR="$ROOT/infra/terraform/tencent"
GR_DIR="$ROOT/infra/terraform/tencent-guardrails"
tf() { terraform -chdir="$TF_DIR" "$@"; }
# CI only (ZC_AUTO_APPROVE=1): no interactive "yes". The gates still run first and fail closed.
APPROVE=(); [[ "${ZC_AUTO_APPROVE:-}" == "1" ]] && APPROVE=(-auto-approve)
gr() { terraform -chdir="$GR_DIR" "$@"; }
die() { echo "BLOCKED: $*" >&2; exit 1; }
require() { command -v "$1" >/dev/null 2>&1 || die "$1 is not installed ($2)"; }
# Rust tooling (preflight, cost guard, artifact build). Rebuilt when sources changed (fast no-op otherwise).
ZC="$ROOT/target/release/zc"
ensure_zc() {
  require cargo "Rust toolchain: https://rustup.rs (plus: rustup target add wasm32-unknown-unknown)"
  cargo build --quiet --release -p zc-cli --manifest-path "$ROOT/Cargo.toml" || die "building zc failed"
}

# Parse KEY=VALUE files WITHOUT executing them. Never echoes values.
read_kv() { # file key -> value
  local f="$1" want="$2" line k v
  [[ -f "$f" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=[[:space:]]*(.*)$ ]] || continue
    k="${BASH_REMATCH[1]}"; v="${BASH_REMATCH[2]}"; v="${v%\"}"; v="${v#\"}"
    if [[ "$k" == "$want" ]]; then printf '%s' "$v"; return 0; fi
  done < "$f"
  return 0
}

load_secrets() {
  local le="$ROOT/local.env"
  : "${ZC_ROOT_SECRET_ID:=$(read_kv "$le" SecretId)}"
  : "${ZC_ROOT_SECRET_KEY:=$(read_kv "$le" SecretKey)}"
  if [[ -z "$ZC_ROOT_SECRET_ID" && -f "$ROOT/.ignore/SecretKey.csv" ]]; then
    local row; row="$(sed -n '2p' "$ROOT/.ignore/SecretKey.csv" | tr -d '\r')"
    ZC_ROOT_SECRET_ID="${row%%,*}"; ZC_ROOT_SECRET_KEY="${row#*,}"
  fi
  local mk; mk="$(read_kv "$le" permenent_key)"; [[ -n "$mk" ]] || mk="$(read_kv "$le" MAKERS_MODELS_KEY)"
  [[ -n "$mk" && -z "${TF_VAR_ai_gateway_api_key:-}" ]] && export TF_VAR_ai_gateway_api_key="$mk"
  local sk; sk="$(read_kv "$le" STUDIO_API_KEY)"
  [[ -n "$sk" && -z "${TF_VAR_studio_api_key:-}" ]] && export TF_VAR_studio_api_key="$sk"
  local su; su="$(read_kv "$le" STUDIO_BASE_URL)"
  [[ -n "$su" && -z "${TF_VAR_studio_base_url:-}" ]] && export TF_VAR_studio_base_url="$su"
  local mo; mo="$(read_kv "$le" MODAL_API_KEY)"
  [[ -n "$mo" && -z "${TF_VAR_modal_api_key:-}" ]] && export TF_VAR_modal_api_key="$mo"
  local mu; mu="$(read_kv "$le" MODAL_BASE_URL)"
  [[ -n "$mu" && -z "${TF_VAR_modal_base_url:-}" ]] && export TF_VAR_modal_base_url="$mu"
  local ak; ak="$(read_kv "$le" ALIBABA_API_KEY)"
  [[ -n "$ak" && -z "${TF_VAR_alibaba_api_key:-}" ]] && export TF_VAR_alibaba_api_key="$ak"
  : "${ZC_DEPLOYER_SECRET_ID:=$(read_kv "$ROOT/.ignore/deployer.env" ZC_DEPLOYER_SECRET_ID)}"
  : "${ZC_DEPLOYER_SECRET_KEY:=$(read_kv "$ROOT/.ignore/deployer.env" ZC_DEPLOYER_SECRET_KEY)}"
  : "${ZC_AUDITOR_SECRET_ID:=$(read_kv "$ROOT/.ignore/auditor.env" ZC_AUDITOR_SECRET_ID)}"
  : "${ZC_AUDITOR_SECRET_KEY:=$(read_kv "$ROOT/.ignore/auditor.env" ZC_AUDITOR_SECRET_KEY)}"
  # The auditor key is exported for preflight/cost guard (also read by Terraform's external gate).
  export ZC_AUDITOR_SECRET_ID ZC_AUDITOR_SECRET_KEY ZC_DEPLOYER_SECRET_ID ZC_DEPLOYER_SECRET_KEY
  export ZC_MAKERS_ZONE_ID="${ZC_MAKERS_ZONE_ID:-$(read_kv "$TF_DIR/terraform.tfvars" makers_zone_id)}"
  # One hash per .ignore/*-client-token file (gateway-client-token first): e.g. the CLI token and
  # the chat page's web-client-token, each revocable by deleting its file and redeploying.
  if [[ -z "${TF_VAR_gateway_token_sha256:-}" && -f "$ROOT/.ignore/gateway-client-token" ]]; then
    local f hashes=()
    for f in "$ROOT/.ignore/gateway-client-token" "$ROOT"/.ignore/*-client-token; do
      [[ -f "$f" ]] || continue
      [[ "$f" != "$ROOT/.ignore/gateway-client-token" || ${#hashes[@]} -eq 0 ]] || continue
      hashes+=("$(tr -d '\r\n' < "$f" | shasum -a 256 | cut -d' ' -f1)")
    done
    TF_VAR_gateway_token_sha256="$(IFS=,; echo "${hashes[*]}")"
    export TF_VAR_gateway_token_sha256
  fi
}

check_shape() { # name id key
  [[ -n "$2" && -n "$3" ]] || die "$1 credentials not found"
  [[ "$2" =~ ^[AI]KID[A-Za-z0-9]{32}$ ]] || die "$1 SecretId does not look like AKID/IKID + 32 chars (got ${#2} chars)"
  [[ "$3" =~ ^[A-Za-z0-9]{32}$ ]] || die "$1 SecretKey should be 32 alphanumeric chars (got ${#3}); re-copy it"
}

use_creds() { # root | deployer : sets TENCENTCLOUD_SECRET_* for Terraform
  case "$1" in
    root)
      check_shape root "${ZC_ROOT_SECRET_ID:-}" "${ZC_ROOT_SECRET_KEY:-}"
      export TENCENTCLOUD_SECRET_ID="$ZC_ROOT_SECRET_ID" TENCENTCLOUD_SECRET_KEY="$ZC_ROOT_SECRET_KEY" ;;
    deployer)
      [[ -n "${ZC_DEPLOYER_SECRET_ID:-}" ]] || die "no deployer key: run 'scripts/iac.sh guardrails-apply' first (the Makers stack never uses the root key)"
      check_shape deployer "$ZC_DEPLOYER_SECRET_ID" "${ZC_DEPLOYER_SECRET_KEY:-}"
      export TENCENTCLOUD_SECRET_ID="$ZC_DEPLOYER_SECRET_ID" TENCENTCLOUD_SECRET_KEY="$ZC_DEPLOYER_SECRET_KEY" ;;
  esac
}

gate_offline() {
  require node "Node 24+ (runs the TypeScript tests directly)"
  echo "== gate: offline tests (cargo test + TypeScript tests)"
  (cd "$ROOT" && npm test --silent >/dev/null 2>&1) || die "tests failed (run npm test)"
  echo "== gate: policy-as-code (OPA + Conftest)"
  require conftest "brew install conftest"; require opa "brew install opa"
  (cd "$ROOT" && opa test policies/ >/dev/null && conftest test config/policy.json edgeone.json config/model-registry.json -p policies/ >/dev/null) \
    || die "policy gate failed (run make policy-test conftest)"
}

gate() {
  gate_offline
  echo "== gate: preflight (evidence + official pricing pages + cost guard)"
  (cd "$ROOT" && "$ZC" preflight --online) || die "preflight failed"
}

require_tf() {
  require terraform "Terraform >= 1.16 (actions)"
  [[ -f "$1/terraform.tfvars" ]] || die "copy $1/terraform.tfvars.example to terraform.tfvars and fill it"
}

write_env() { # file prefix id key
  (umask 077; printf '%s_SECRET_ID=%s\n%s_SECRET_KEY=%s\n' "$2" "$3" "$2" "$4" > "$1")
}

guardrails_apply() {
  gate_offline
  require_tf "$GR_DIR"; use_creds root
  gr apply -input=false
  write_env "$ROOT/.ignore/deployer.env" ZC_DEPLOYER "$(gr output -raw deployer_secret_id)" "$(gr output -raw deployer_secret_key)"
  write_env "$ROOT/.ignore/auditor.env" ZC_AUDITOR "$(gr output -raw auditor_secret_id)" "$(gr output -raw auditor_secret_key)"
  chmod 600 "$GR_DIR/terraform.tfstate" 2>/dev/null || true
  echo "Wrote .ignore/deployer.env and .ignore/auditor.env (mode 600)."
  echo "Next: scripts/iac.sh guard   (cost guard with the new auditor key)"
}

deploy() {
  local env="$1"
  gate
  require_tf "$TF_DIR"; use_creds deployer
  echo "== build artifact"
  (cd "$ROOT" && "$ZC" build)
  echo "== make sure project + env vars match the config"
  tf apply -input=false ${APPROVE[@]+"${APPROVE[@]}"}
  echo "== deploy ($env)"
  local extra=()
  [[ "$env" == "production" ]] && extra=(-var=allow_production=true)
  tf apply -input=false ${APPROVE[@]+"${APPROVE[@]}"} ${extra[@]+"${extra[@]}"} -invoke="action.tencentcloud_makers_deployment.${env}"
  echo "Deployment submitted. Check: scripts/iac.sh status"
}

load_secrets
cmd="${1:-help}"
case "$cmd" in help|-h|--help) ;; *) ensure_zc ;; esac
case "$cmd" in
  guardrails-init) require_tf "$GR_DIR"; gr init ;;
  guardrails-plan) gate_offline; require_tf "$GR_DIR"; use_creds root; gr plan -input=false ;;
  guardrails-apply) guardrails_apply ;;
  gate) gate; echo "All gates passed." ;;
  init) require_tf "$TF_DIR"; tf init ;;
  plan) gate; require_tf "$TF_DIR"; use_creds deployer; tf plan -input=false ;;
  apply) gate; require_tf "$TF_DIR"; use_creds deployer; tf apply -input=false ${APPROVE[@]+"${APPROVE[@]}"} ;;
  deploy-preview) deploy preview ;;
  deploy-production)
    [[ "${CONFIRM_ZERO_COST:-}" == "yes" ]] || die "set CONFIRM_ZERO_COST=yes after completing docs/RELEASE_GATES.md"
    deploy production ;;
  guard) shift; "$ZC" guard "$@" ;;
  emergency-stop) "$ZC" emergency-stop ;;
  status) require_tf "$TF_DIR"; use_creds deployer; tf apply -input=false -refresh-only -auto-approve >/dev/null; tf output -json deployments ;;
  destroy) require_tf "$TF_DIR"; use_creds deployer; tf destroy -input=false ;;
  *) sed -n '2,21p' "$0"; exit 1 ;;
esac
