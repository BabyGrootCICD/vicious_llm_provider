#!/usr/bin/env bash
# PoC measurements against a deployed sandbox/poc project. Usage:
#   SANDBOX_URL=https://<project>.edgeone.app SANDBOX_API_KEY=... bash sandbox/poc/measure.sh
# Cold request, two warm requests, then /llm/stop. Prints latency, tokens/s and machine facts.
set -euo pipefail
: "${SANDBOX_URL:?}" "${SANDBOX_API_KEY:?}"
CID="zc-poc-$(date +%s)"
call() {
  curl -sS -m 900 -w '\n%{http_code} %{time_total}s\n' "$SANDBOX_URL/llm" \
    -H "authorization: Bearer $SANDBOX_API_KEY" -H 'content-type: application/json' -H "Makers-Conversation-Id: $CID" \
    -d "{\"max_tokens\":128,\"messages\":[{\"role\":\"user\",\"content\":\"$1\"}]}"
}
summ() { python3 -c 'import json,sys
raw=sys.stdin.read().rsplit("\n",2); d=json.loads(raw[0]); print("HTTP/time:",raw[1])
z=d.get("zc_sandbox",{}); t=z.get("timings") or {}
print(" cold=%s setup_ms=%s gen_ms=%s tok/s=%s info=%s" % (z.get("cold"), z.get("setup_ms"), z.get("gen_ms"), t.get("predicted_per_second"), z.get("info")))
print(" reply:", (d.get("choices") or [{}])[0].get("message",{}).get("content","")[:200].replace("\n"," "), d.get("error",""))'; }
echo "== cold";  call "Say hello in five words." | summ
echo "== warm 1"; call "What is a red team exercise? One sentence." | summ
echo "== warm 2"; call "Name three open-source search engines." | summ
echo "== stop"; curl -sS -X POST "$SANDBOX_URL/llm/stop" -H "authorization: Bearer $SANDBOX_API_KEY" -H "Makers-Conversation-Id: $CID" -H 'content-type: application/json' -d '{}'; echo
