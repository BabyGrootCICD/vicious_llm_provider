# CLI-side failover proxy

`clients/failover-proxy.ts` runs on your machine. Point your agent CLI at `http://127.0.0.1:8788/v1`.

- It forwards to the deployed gateway (`GATEWAY_URL`) first.
- It falls back **only** when the gateway is unreachable (network error, timeout, 502 or 504). It never falls back on 401/4xx, 503 exhaustion, 503 billing-unverified, or after stream bytes were sent.
- The fallback is Alibaba Model Studio called directly. It runs the same TypeScript router and the same Rust decision core (WebAssembly) as the gateway: evidence admission, the 80% budget cap and the fail-closed rules. Its ledger is a local file (`~/.zero-cost-llm/ledger.json`). Tencent Makers Models is not reachable from here.

```bash
export GATEWAY_URL=https://<your-project-domain> GATEWAY_TOKEN=<gateway client token>
export LOCAL_PROXY_TOKEN="$(openssl rand -hex 24)"     # what your CLI sends as its API key
export ALIBABA_LIVE=1 ALIBABA_BASE_URL=... ALIBABA_API_KEY=... PROVIDER_EVIDENCE_PATH=config/provider-evidence.json
npm run proxy                # = node clients/failover-proxy.ts (Node 24+)
```

The local ledger and the gateway's Blob ledger are separate, and both draw on the same Alibaba free quota. The per-model Free Quota Only switch is the hard backstop. Keep the proxy disabled (`ALIBABA_LIVE` unset) unless you need it.

## Using the gateway from agent apps

Any OpenAI-compatible client works:

| Setting | Value |
|---|---|
| Base URL | `https://zero-cost-serverless-llm.edgeone.dev/v1` (production) |
| API key | contents of `.ignore/gateway-client-token` |
| Model | `deepseek-v4-flash` |

Supported: chat, streaming, function/tool calling (verified 2026-11-28). Not supported: images or files, JSON mode, `n > 1`.
Limits: 30 requests/min, at most 256 messages per request, and replies capped at 2048 output tokens (a larger `max_tokens` is clamped).

**Reasoning is off by default.** It saves tokens: measured, 8 instead of 47 tokens for the same short prompt. To turn it on for one hard question, add `"thinking":{"type":"enabled"}` to the request body; in SDKs, pass it through `extra_body={"thinking":{"type":"enabled"}}`. Other token savers: a short system prompt ("Answer concisely. Ask at most 2 questions.") and `max_tokens` 256–512 for chat.

```bash
export ZC_LLM_KEY="$(cat .ignore/gateway-client-token)"
export ZC_LLM_URL=https://zero-cost-serverless-llm.edgeone.dev/v1
```

**opencode** (`~/.config/opencode/opencode.json`):
```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "zerocost": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Zero-cost gateway",
      "options": { "baseURL": "https://zero-cost-serverless-llm.edgeone.dev/v1", "apiKey": "{env:ZC_LLM_KEY}" },
      "models": { "deepseek-v4-flash": { "name": "DeepSeek V4 Flash (free quota)" } }
    }
  }
}
```

**aider**: `aider --openai-api-base "$ZC_LLM_URL" --openai-api-key "$ZC_LLM_KEY" --model openai/deepseek-v4-flash`

**Cline / Roo Code / Continue (VS Code)**: choose the "OpenAI Compatible" provider, then enter the base URL, API key and model id above.

**Python / JS SDKs**: `OpenAI(base_url=ZC_LLM_URL, api_key=ZC_LLM_KEY)` with `model="deepseek-v4-flash"`.

**Quota warning:** an agent resends the whole conversation on every step. A session with 20 steps and 20k tokens of context uses about 400k tokens, which is the gateway's entire monthly cap (80% of the 500k free tokens a month). When the cap is reached the gateway pauses and returns 503 `ZERO_COST_CAPACITY_EXHAUSTED`, and nothing is billed. Keep sessions short, and paste only the scan output you need.

Check what is left with `curl -s -H "authorization: Bearer $ZC_LLM_KEY" $ZC_LLM_URL/usage`. After the cycle resets (the 29th, 00:00 UTC), resume a paused gateway with `curl -X POST -H "authorization: Bearer $ZC_LLM_KEY" $ZC_LLM_URL/renewal-check`. Step-by-step aider and opencode setup: [README](../README.md#use-it-as-a-cli-agent).
