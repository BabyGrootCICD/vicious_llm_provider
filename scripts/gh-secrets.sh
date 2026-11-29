#!/usr/bin/env bash
# Push the CI secrets/variables for .github/workflows/preflight_and_cjeckand_deploy.yml and
# cost-guard.yml with the GitHub CLI. Values are read from the git-ignored local files and piped
# to `gh` on stdin: they are never echoed, never put on a command line, never written elsewhere.
#
#   scripts/gh-secrets.sh            # everything (requires: gh auth login, admin on the repo)
#   scripts/gh-secrets.sh evidence   # only PROVIDER_EVIDENCE_JSON (re-run after each re-attestation, <= 7 days)
#   scripts/gh-secrets.sh list       # show names that are set (values are never readable)
#
# The ROOT key is never uploaded. CI only gets the restricted deployer + read-only auditor keys.
# Override the target with GH_REPO=owner/name.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
die() { echo "BLOCKED: $*" >&2; exit 1; }
command -v gh >/dev/null || die "install the GitHub CLI: brew install gh"
gh auth status >/dev/null 2>&1 || die "run: gh auth login"
REPO="${GH_REPO:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}"
ZC="$ROOT/target/release/zc"
[[ -x "$ZC" ]] || cargo build --quiet --release -p zc-cli --manifest-path "$ROOT/Cargo.toml" || die "building zc failed (install Rust: https://rustup.rs)"

kv() { # file key -> value (KEY=VALUE, optional quotes), without executing the file
  [[ -f "$1" ]] || return 0
  grep -E "^[[:space:]]*$2[[:space:]]*=" "$1" | head -1 | sed -E 's/^[^=]*=[[:space:]]*//; s/^"//; s/"[[:space:]]*$//' | tr -d '\r\n'
}

put_secret() { # name value
  [[ -n "$2" ]] || die "$1: no value found locally"
  printf '%s' "$2" | gh secret set "$1" --repo "$REPO" >/dev/null
  echo "secret   $1  (${#2} chars)"
}
put_var() { gh variable set "$1" --repo "$REPO" --body "$2" >/dev/null; echo "variable $1 = $2"; }

evidence() {
  local f="$ROOT/config/provider-evidence.json"
  [[ -f "$f" ]] || die "config/provider-evidence.json missing"
  local min; min="$("$ZC" json-min "$f")" || die "evidence is not valid JSON"
  put_secret PROVIDER_EVIDENCE_JSON "$min"
}

all() {
  echo "Target repo: $REPO"
  put_secret ZC_DEPLOYER_SECRET_ID  "$(kv "$ROOT/.ignore/deployer.env" ZC_DEPLOYER_SECRET_ID)"
  put_secret ZC_DEPLOYER_SECRET_KEY "$(kv "$ROOT/.ignore/deployer.env" ZC_DEPLOYER_SECRET_KEY)"
  put_secret ZC_AUDITOR_SECRET_ID   "$(kv "$ROOT/.ignore/auditor.env" ZC_AUDITOR_SECRET_ID)"
  put_secret ZC_AUDITOR_SECRET_KEY  "$(kv "$ROOT/.ignore/auditor.env" ZC_AUDITOR_SECRET_KEY)"
  put_secret ZC_MAKERS_ZONE_ID      "$(kv "$ROOT/infra/terraform/tencent/terraform.tfvars" makers_zone_id)"
  local mk; mk="$(kv "$ROOT/local.env" permenent_key)"; [[ -n "$mk" ]] || mk="$(kv "$ROOT/local.env" MAKERS_MODELS_KEY)"
  put_secret MAKERS_MODELS_KEY "$mk"
  put_secret GATEWAY_CLIENT_TOKEN "$(tr -d '\r\n' < "$ROOT/.ignore/gateway-client-token")"
  evidence
  local pid; pid="$(terraform -chdir="$ROOT/infra/terraform/tencent" output -raw project_id 2>/dev/null || true)"
  [[ "$pid" =~ ^makers- ]] || die "no project_id in local Terraform state (run scripts/deploy.sh safe once locally first)"
  put_var ZC_MAKERS_PROJECT_ID "$pid"
  put_var ZC_TENCENT_LIVE "$(kv "$ROOT/infra/terraform/tencent/terraform.tfvars" tencent_live | tr -d ' ')"
  # Deployment environments (create only; add required reviewers in Settings -> Environments if wanted).
  for e in preview production; do gh api -X PUT "repos/$REPO/environments/$e" >/dev/null && echo "environment $e"; done
  echo "Done. Root key NOT uploaded (by design)."
}

case "${1:-all}" in
  all) all ;;
  evidence) evidence ;;
  list) gh secret list --repo "$REPO"; gh variable list --repo "$REPO" ;;
  *) sed -n '2,12p' "$0"; exit 1 ;;
esac
