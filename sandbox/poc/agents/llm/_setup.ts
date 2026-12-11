// Shell script run inside the Makers Sandbox on a cold instance: fetch a pinned llama.cpp CPU
// build and the 1B abliterated GGUF (both sha256-checked), then start llama-server on localhost.
// Prints one JSON line of machine facts (for the PoC measurements in sandbox/README.md).
export const PORT = 8081;
export const LLAMA_TAG = 'b13098';
export const MODEL_DIGEST = 'bfbd2ecd299cb52a8b6fcfca10bca2251c8c091cde4c24bbfc9179039eeeea74'; // huihui_ai/llama3.2-abliterate:1b (Q4_K_M, 955 MB)

export const SETUP_SH = String.raw`set -euo pipefail
D=/tmp/zc; mkdir -p "$D"; cd "$D"
case "$(uname -m)" in
  x86_64)  A=x64;   SHA=6e9891c4d3af850a1f879aae301e2cc0c45f30d5da2efae9551788cfe2e627e8 ;;
  aarch64) A=arm64; SHA=674b306380e26196eefc4faa1325b4fac6b98786cfe9d338274f41bcff4149ae ;;
  *) echo "unsupported arch $(uname -m)" >&2; exit 2 ;;
esac
t0=$(date +%s)
if [ ! -d llama ]; then
  curl -fsSL -o llama.tgz "https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_TAG}/llama-${LLAMA_TAG}-bin-ubuntu-$A.tar.gz"
  echo "$SHA  llama.tgz" | sha256sum -c - >&2
  mkdir -p llama && tar xzf llama.tgz -C llama && rm -f llama.tgz
fi
t1=$(date +%s)
if [ ! -f model.gguf ]; then
  curl -fsSL -o model.part "https://registry.ollama.ai/v2/huihui_ai/llama3.2-abliterate/blobs/sha256:${MODEL_DIGEST}"
  echo "${MODEL_DIGEST}  model.part" | sha256sum -c - >&2
  mv model.part model.gguf
fi
t2=$(date +%s)
SERVER=$(find "$D/llama" -name llama-server -type f | head -n1)
[ -n "$SERVER" ] || { echo "llama-server not found in archive" >&2; exit 3; }
LIB=$(dirname "$SERVER")
if ! curl -sf http://127.0.0.1:${PORT}/health >/dev/null; then
  LD_LIBRARY_PATH="$LIB" nohup "$SERVER" -m model.gguf --host 127.0.0.1 --port ${PORT} -c 4096 -t "$(nproc)" --jinja >server.log 2>&1 &
  for i in $(seq 120); do curl -sf http://127.0.0.1:${PORT}/health >/dev/null && break; sleep 1; done
  curl -sf http://127.0.0.1:${PORT}/health >/dev/null || { tail -n 30 server.log >&2; exit 4; }
fi
t3=$(date +%s)
MEM=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
DISK=$(df -m /tmp | awk 'NR==2 {print $4}')
printf '{"arch":"%s","nproc":%s,"mem_mb":%s,"tmp_free_mb":%s,"llama_s":%s,"model_s":%s,"load_s":%s}\n' "$(uname -m)" "$(nproc)" "$MEM" "$DISK" $((t1-t0)) $((t2-t1)) $((t3-t2))
`;
