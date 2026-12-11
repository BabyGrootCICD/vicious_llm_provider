# zero-cost-serverless-llm

A headless, OpenAI-compatible LLM gateway. **Tencent EdgeOne Makers Free.(to be clear, i just want to take advantage of it) ** is the only infrastructure and the primary inference provider (Makers Models). **Alibaba Model Studio** is an optional fallback that runs inference only, in Singapore, with Free Quota Only turned on.
**Lifetime billing maximum: USD 0. Unknown billing state means fail closed.** There is no UI, VM, Kubernetes, GPU or paid plan.

**Status (v0.3.0):** the gateway, routing, ledger, preflight and tests are implemented. **Both providers are disabled** until the accounts are registered and evidence is recorded (see [docs/REGISTRATION.md](docs/REGISTRATION.md)). Live calls have not been exercised against real accounts yet.

**Uncensored model (2026-12):** `llama3.2-abliterate` runs `huihui_ai/llama3.2-abliterate:3b` on the
Tencent Cloud Studio **free** GPU (self-hosted, hard-capped at 8,000 of the 10,000 free minutes a month,
10-minute idle stop) with SearXNG web search, and falls back to Makers DeepSeek while that workspace is
stopped: see [studio/README.md](studio/README.md). **Modal GPU (2026-12):** `gemma-4-31b-heretic` (Gemma 4 31B, Heretic-decensored, Q4_K_M) runs on
llama.cpp on a Modal A10G paid only from the Starter $30/month credit (app-side cap $24, workspace
budget and $0 spend limit as the hard stop), falling back to Makers DeepSeek: see
[modal_llm/README.md](modal_llm/README.md). The [local Mac setup](local/README.md) uses native
Ollama with Llama 3.1 8B, SearXNG web search, and local document retrieval in Open WebUI.

## Quick start (Node.js 22+, no npm dependencies)
```bash
npm test                     # offline tests
npm run preflight            # exits 1 until evidence exists and --online drift check passes
scripts/iac.sh gate          # tests + OPA + Conftest + preflight --online (no cloud writes)
scripts/iac.sh plan          # Terraform plan (gated); see infra/terraform/tencent/README.md
scripts/iac.sh deploy-preview  # gate → build/makers → Terraform deployment action

export MOCK_GATEWAY_TOKEN="$(openssl rand -hex 24)"
npm run dev                  # mock gateway at http://127.0.0.1:8787/v1 (no cloud calls)
MOCK_PRIMARY=exhausted npm run dev   # simulate Tencent quota exhaustion → Alibaba mock fallback
curl -s -H "authorization: Bearer $MOCK_GATEWAY_TOKEN" -d '{"model":"mock-model","messages":[{"role":"user","content":"hi"}]}' http://127.0.0.1:8787/v1/chat/completions
```

## Endpoints
| Route | Runtime | Notes |
|---|---|---|
| `GET /health` | Edge Function | Liveness only |
| `GET /v1/models` | Cloud Function | Lists only models with an admitted route |
| `POST /v1/chat/completions` | Cloud Function | Non-streaming and SSE; tools and `response_format` only when the route declares the capability |
| `GET\|POST /v1/studio/usage` | Cloud Function | Cloud Studio GPU minutes this month (GET), watchdog heartbeat (POST) |

## Layout
- `cloud-functions/`, `edge-functions/`: Makers file-based routes
- `src/`: policy/admission, router, budget ledger, validation, auth, HTTP and SSE
- `providers/`: Tencent Makers Models, Alibaba Model Studio, mock
- `config/`: policy, model registry, evidence template, pricing-drift watch list
- `infra/terraform/tencent/`: Terraform (Makers project, env vars, spend alert, deployment actions); `infra/terraform/alibaba/`: why Alibaba is console-only
- `scripts/`: `iac.sh` (Terraform driver), `build-makers.js` (artifact), `preflight.js` (gate), `local-mock.js`
- `clients/`: CLI-side failover proxy (see [clients/README.md](clients/README.md))
- `policies/`: Conftest/OPA gate (mirrors `src/policy.js`)
- `docs/`: [architecture](docs/ARCHITECTURE.md), [registration runbook](docs/REGISTRATION.md), [release gates, threat model and test matrix](docs/RELEASE_GATES.md), [official sources](docs/SOURCES.md)

Do not remove a gate just to make a deploy pass. If zero cost cannot be proven, the gateway stays disabled.
