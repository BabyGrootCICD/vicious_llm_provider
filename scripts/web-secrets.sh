#!/usr/bin/env bash
# Push the chat page's Cloudflare Access settings from local.env (gitignored) to the
# zc-chat Pages project as secrets. Values go over stdin; nothing is echoed.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="$ROOT/local.env"
for k in ACCESS_TEAM_DOMAIN ACCESS_AUD ALLOWED_EMAILS; do
  v="$(grep -E "^$k=" "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
  [[ -n "$v" ]] || { echo "missing $k in local.env" >&2; exit 1; }
  printf '%s' "$v" | (cd "$ROOT/web" && npx wrangler pages secret put "$k" --project-name zc-chat) >/dev/null
  echo "set $k"
done
