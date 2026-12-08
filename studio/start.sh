#!/usr/bin/env bash
# Start everything in the Cloud Studio GPU workspace. Run it each time the workspace starts
# (set it as the workspace start command, or run it first thing in the terminal):
#
#   bash studio/start.sh
#
# Order matters: the watchdog starts FIRST, so the minute count and the idle/cap shutdown are
# active before anything else can use the GPU. Idempotent: services already running are kept.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIR="${ZC_STUDIO_DIR:-$HOME/.zc-studio}"
mkdir -p "$DIR"
chmod 700 "$DIR"
[[ -f "$DIR/env" ]] || { echo "Missing $DIR/env: copy studio/env.example there and fill it in." >&2; exit 1; }
set -a; source "$DIR/env"; set +a
: "${ZC_STUDIO_MODEL:=huihui_ai/llama3.2-abliterate:3b}"
export ZC_STUDIO_DIR="$DIR"
running() { pgrep -f "$1" >/dev/null 2>&1; }
log() { printf '[start] %s\n' "$*"; }

# 1. Watchdog (minutes, idle stop, monthly cap).
if ! running "$HERE/watchdog.py"; then
  nohup python3 -I "$HERE/watchdog.py" >>"$DIR/watchdog.out" 2>&1 &
  sleep 2
  running "$HERE/watchdog.py" || { echo "watchdog failed to start: see $DIR/watchdog.out" >&2; exit 1; }
  log "watchdog started ($(tail -n1 "$DIR/watchdog.log" 2>/dev/null))"
fi

# 2. Python deps for the proxy and SearXNG (into a venv on the persistent disk).
if [[ ! -x "$DIR/venv/bin/python" ]]; then
  python3 -m venv "$DIR/venv"
  "$DIR/venv/bin/pip" install -q --upgrade pip setuptools wheel
  "$DIR/venv/bin/pip" install -q aiohttp pyyaml
fi

# 3. Ollama on localhost only (GPU), then the model.
if ! command -v ollama >/dev/null; then
  curl -fsSL https://ollama.com/install.sh | sh
fi
if ! running "ollama serve"; then
  OLLAMA_HOST=127.0.0.1:11434 OLLAMA_KEEP_ALIVE=10m nohup ollama serve >>"$DIR/ollama.log" 2>&1 &
  for _ in $(seq 30); do curl -fsS http://127.0.0.1:11434/api/version >/dev/null 2>&1 && break; sleep 1; done
fi
ollama list | grep -q "^${ZC_STUDIO_MODEL} " || ollama pull "$ZC_STUDIO_MODEL"
log "ollama ready with $ZC_STUDIO_MODEL"

# 4. SearXNG on 127.0.0.1:8888 (JSON enabled).
if [[ ! -d "$DIR/searxng" ]]; then
  git clone --depth 1 "${SEARXNG_GIT:-https://github.com/searxng/searxng.git}" "$DIR/searxng"
  "$DIR/venv/bin/pip" install -q -r "$DIR/searxng/requirements.txt"
  "$DIR/venv/bin/pip" install -q --no-build-isolation -e "$DIR/searxng"
fi
if [[ ! -f "$DIR/searxng-settings.yml" ]]; then
  sed "s/__SECRET__/$(openssl rand -hex 32)/" "$HERE/searxng-settings.yml" >"$DIR/searxng-settings.yml"
  chmod 600 "$DIR/searxng-settings.yml"
fi
if ! running "searx.webapp"; then
  SEARXNG_SETTINGS_PATH="$DIR/searxng-settings.yml" nohup "$DIR/venv/bin/python" -m searx.webapp >>"$DIR/searxng.log" 2>&1 &
fi
log "searxng started"

# 5. Proxy (auth + RAG) on 127.0.0.1:8080.
if ! running "$HERE/proxy.py"; then
  nohup "$DIR/venv/bin/python" "$HERE/proxy.py" >>"$DIR/proxy.log" 2>&1 &
  for _ in $(seq 20); do curl -fsS http://127.0.0.1:8080/healthz >/dev/null 2>&1 && break; sleep 1; done
fi
log "proxy listening on 127.0.0.1:8080"

# 6. Public HTTPS: Cloudflare named tunnel (stable hostname -> STUDIO_BASE_URL).
if [[ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]]; then
  if [[ ! -x "$DIR/cloudflared" ]]; then
    curl -fsSL -o "$DIR/cloudflared" "${CLOUDFLARED_URL:-https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64}"
    chmod +x "$DIR/cloudflared"
  fi
  if ! running "cloudflared tunnel"; then
    TUNNEL_TOKEN="$CLOUDFLARE_TUNNEL_TOKEN" nohup "$DIR/cloudflared" tunnel --no-autoupdate run >>"$DIR/cloudflared.log" 2>&1 &
  fi
  log "tunnel started"
else
  log "CLOUDFLARE_TUNNEL_TOKEN not set: expose port 8080 another way (see studio/README.md)"
fi

touch "$DIR/last_activity"
log "ready. Idle stop after ${ZC_STUDIO_IDLE_MIN:-10} min; log: $DIR/watchdog.log"
