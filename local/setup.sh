#!/usr/bin/env bash
# Local (Mac, Apple Silicon) setup: Ollama natively + the uncensored models, then SearXNG settings.
#   bash local/setup.sh               # huihui_ai/llama3.2-abliterate:3b (2.2 GB, fits 16 GB RAM)
#   bash local/setup.sh --with-dolphin  # also dolphin3 (Llama 3.1 8B, 4.9 GB)
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODEL=huihui_ai/llama3.2-abliterate:3b

if ! command -v ollama >/dev/null; then
  command -v brew >/dev/null || { echo "Install Homebrew or Ollama (https://ollama.com/download) first." >&2; exit 1; }
  brew install ollama
fi
if ! curl -fsS http://127.0.0.1:11434/api/version >/dev/null 2>&1; then
  (brew services start ollama >/dev/null 2>&1) || (nohup ollama serve >/tmp/ollama.log 2>&1 &)
  for _ in $(seq 30); do curl -fsS http://127.0.0.1:11434/api/version >/dev/null 2>&1 && break; sleep 1; done
fi
ollama pull "$MODEL"
[[ "${1:-}" == "--with-dolphin" ]] && ollama pull dolphin3

if [[ ! -f "$HERE/searxng/settings.yml" ]]; then
  sed "s/__SECRET__/$(openssl rand -hex 32)/" "$HERE/searxng/settings.template.yml" >"$HERE/searxng/settings.yml"
  chmod 600 "$HERE/searxng/settings.yml"
fi
echo "Ready. Next: docker compose -f local/docker-compose.yml up -d  then open http://localhost:3000"
echo "OpenAI-compatible API for other tools: http://127.0.0.1:11434/v1  (model: $MODEL)"
