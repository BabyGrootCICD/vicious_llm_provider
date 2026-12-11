#!/usr/bin/env bash
# Prepare native Ollama, the chat and embedding models, and SearXNG settings.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODEL=mannix/llama3.1-8b-abliterated:latest
EMBEDDING_MODEL=nomic-embed-text:v1.5

if [[ $# -gt 1 || ( $# -eq 1 && "$1" != --with-dolphin ) ]]; then
  echo "Usage: bash local/setup.sh [--with-dolphin]" >&2
  exit 2
fi

if ! command -v ollama >/dev/null; then
  command -v brew >/dev/null || { echo "Install Homebrew or Ollama (https://ollama.com/download) first." >&2; exit 1; }
  brew install ollama
fi
if ! curl -fsS http://127.0.0.1:11434/api/version >/dev/null 2>&1; then
  (brew services start ollama >/dev/null 2>&1) || (nohup ollama serve >/tmp/ollama.log 2>&1 &)
  for _ in $(seq 30); do curl -fsS http://127.0.0.1:11434/api/version >/dev/null 2>&1 && break; sleep 1; done
fi
curl -fsS http://127.0.0.1:11434/api/version >/dev/null || {
  echo "Start Ollama and run this script again." >&2
  exit 1
}

for model in "$MODEL" "$EMBEDDING_MODEL"; do
  ollama show "$model" >/dev/null 2>&1 || ollama pull "$model"
done
if [[ "${1:-}" == --with-dolphin ]]; then
  ollama show dolphin3 >/dev/null 2>&1 || ollama pull dolphin3
fi

if [[ ! -f "$HERE/searxng/settings.yml" ]]; then
  secret="$(openssl rand -hex 32)"
  (umask 077; sed "s/__SECRET__/$secret/" "$HERE/searxng/settings.template.yml" >"$HERE/searxng/settings.yml")
fi
echo "Ready. Next: docker compose -f local/docker-compose.yml up -d  then open http://localhost:3000"
echo "OpenAI-compatible API for other tools: http://127.0.0.1:11434/v1  (model: $MODEL)"
