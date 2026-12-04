# zero-cost-serverless-llm

A headless, OpenAI-compatible LLM gateway that runs entirely on **Tencent EdgeOne Makers Free** and serves
**DeepSeek V4 Flash** (`@makers/deepseek-v4-flash`) out of the Makers free token quota.

**Rust first:** every zero-cost decision is made in Rust, in `crates/zc-core`. In the Makers Cloud Functions it runs as WebAssembly, and in the `zc` CLI it runs natively. The CLI also does the preflight, cost guard, kill switch, smoke tests and artifact build. Only the parts the platform forces to be JavaScript are TypeScript: the function entry points, HTTP/SSE, Blob ledger I/O and provider `fetch`. There is no hand-written JavaScript in the repo (see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#languages-rust-wherever-the-platform-allows-typescript-where-it-doesnt)).
An Alibaba Model Studio free-quota fallback exists in code but is **disabled**.

**Lifetime billing maximum: USD 0. Unknown billing state means fail closed.** No UI, VM, Kubernetes, GPU or paid plan.

## Status (v0.5.0, 2026-11-29; branch `rust-port`)
| | |
|---|---|
| Production | `https://zero-cost-serverless-llm.edgeone.dev/v1`, live (`TENCENT_LIVE=true`) |
| Model | `deepseek-v4-flash` → `@makers/deepseek-v4-flash`: chat, streaming, tool calling |
| Verified | Gates 1–4 and 6 of [docs/RELEASE_GATES.md](docs/RELEASE_GATES.md); probe smoke on production; cost guard `month-to-date spend 0` |
| Alibaba fallback | disabled (no evidence) |
| CI | [`.github/workflows/preflight_and_cjeckand_deploy.yml`](.github/workflows/preflight_and_cjeckand_deploy.yml) plus the hourly `cost-guard.yml` |
| Next evidence re-attestation | by **2026-12-05** (evidence expires 7 days after `verified_at`; see [docs/OPERATIONS.md](docs/OPERATIONS.md)) |

## Use it
| Setting | Value |
|---|---|
| Base URL | `https://zero-cost-serverless-llm.edgeone.dev/v1` |
| API key | contents of `.ignore/gateway-client-token` (git-ignored; only its SHA-256 is deployed) |
| Model | `deepseek-v4-flash` |

```bash
curl https://zero-cost-serverless-llm.edgeone.dev/v1/chat/completions \
  -H "authorization: Bearer $(cat .ignore/gateway-client-token)" -H 'content-type: application/json' \
  -d '{"model":"deepseek-v4-flash","max_tokens":512,"messages":[
        {"role":"system","content":"Answer concisely. Ask at most 2 questions."},
        {"role":"user","content":"hi"}]}'
```
Agent apps (opencode, aider, Cline/Roo/Continue, OpenAI SDKs): see [Use it as a CLI agent](#use-it-as-a-cli-agent) below and [clients/README.md](clients/README.md).

### Private chat page
`web/` is a small chat page with a live meter for every free-tier resource. It runs on **Cloudflare Pages** behind
**Cloudflare Access** (Zero Trust), so only you can open it. A Pages Function adds the gateway token server-side,
so the token never reaches the browser. Setup: [web/README.md](web/README.md). Local preview:
`GATEWAY_TOKEN=... npm run web:dev` (see `scripts/web-dev.ts`).

### Use it as a CLI agent
Both tools below talk to the gateway as an OpenAI-compatible provider. Set two variables once per shell:
```bash
export ZC_LLM_URL=https://zero-cost-serverless-llm.edgeone.dev/v1
export ZC_LLM_KEY="$(cat .ignore/gateway-client-token)"   # better: a separate token per tool (see below)
curl -s -H "authorization: Bearer $ZC_LLM_KEY" $ZC_LLM_URL/usage | jq '.resources.model_tokens'   # tokens left this cycle
```

**aider** (pair-programming in your git repo):
```bash
pipx install aider-chat                    # or: python -m pip install aider-install && aider-install
cd your-repo
aider --openai-api-base "$ZC_LLM_URL" --openai-api-key "$ZC_LLM_KEY" \
      --model openai/deepseek-v4-flash \
      --map-tokens 1024 --no-auto-commits --no-show-model-warnings \
      src/the_file_you_want_changed.py     # add only the files the change needs
```
Or keep the settings in `.aider.conf.yml` (in the repo or your home directory):
```yaml
openai-api-base: https://zero-cost-serverless-llm.edgeone.dev/v1
model: openai/deepseek-v4-flash
map-tokens: 1024
auto-commits: false
show-model-warnings: false
# key: export OPENAI_API_KEY="$ZC_LLM_KEY" instead of writing it here
```
In the chat, `/add file` and `/drop file` control what is sent; `/tokens` shows what the next request costs; `/clear`
starts fresh (cheaper than a long history).

**opencode** (terminal coding agent):
```bash
curl -fsSL https://opencode.ai/install | bash     # or: npm i -g opencode-ai
```
`~/.config/opencode/opencode.json`:
```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "zerocost": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Zero-cost gateway",
      "options": { "baseURL": "https://zero-cost-serverless-llm.edgeone.dev/v1", "apiKey": "{env:ZC_LLM_KEY}" },
      "models": { "deepseek-v4-flash": { "name": "DeepSeek V4 Flash (free tier)" } }
    }
  },
  "model": "zerocost/deepseek-v4-flash"
}
```
Run `opencode` in your project; `/models` switches models, `/new` starts a fresh (cheaper) session.

**Token budget for agents.** An agent resends the whole conversation on every step: 20 steps × 20k tokens of
context is 400k tokens, the entire monthly cap. Keep sessions short, add only the files needed, and check
`$ZC_LLM_URL/usage`. When a cap is reached the gateway returns 503 `ZERO_COST_CAPACITY_EXHAUSTED` and stays paused
until the next cycle; then run `curl -X POST -H "authorization: Bearer $ZC_LLM_KEY" $ZC_LLM_URL/renewal-check`
(or press **Check renewal** on the chat page). Nothing is ever billed.

**One token per tool.** `scripts/iac.sh` deploys the SHA-256 of every `.ignore/*-client-token` file, so give the
chat page (and any agent) its own token and revoke one by deleting its file and redeploying:
```bash
openssl rand -hex 32 > .ignore/web-client-token      # or .ignore/aider-client-token, ...
CONFIRM_ZERO_COST=yes scripts/deploy.sh production   # deploys every token's hash
```

### Saving tokens (500k free model tokens a month for the whole account; the gateway stops at 80% = 400k per cycle)
- **Reasoning is off by default.** The gateway sends `thinking: {type:"disabled"}` upstream unless the request
  includes `"thinking":{"type":"enabled"}`. Measured 2026-11-29 on the same prompt: 33 prompt + 14 completion tokens with
  reasoning, **7 + 1 without**. `reasoning_effort` and `enable_thinking` had no effect. Operator switch:
  `limits.default_thinking` in `config/policy.json`.
- Turn reasoning on only for hard questions (exploit analysis, multi-step reasoning).
- Use a short system prompt ("answer concisely") and set `max_tokens` to 256–512 for chat. Output is capped at 2048 in any case.
- Agents resend the whole conversation on every step: keep sessions short and paste only the output you need.
- Track usage in the Makers console → **Usage**.

### Free-tier policy: every resource stays under the official free limits
The official EdgeOne Makers limits page (https://pages.edgeone.ai/document/limits-and-quotas, read 2026-12-04) is
the policy, in `config/policy.json` → `free_tier`. Every resource has a hard stop at 80% of its free limit:

| Resource | Free limit | Gateway stop | How it is metered |
|---|---|---|---|
| Model tokens | 500,000 / month | 400,000 | token ledger (reserve worst case, settle real usage) |
| Cloud Function executions | 1,000,000 / month | 800,000 | every call counted, before auth |
| Edge Function executions | 3,000,000 / month | 2,400,000 | 0: no Edge Functions are deployed (`zc build` enforces it) |
| KV storage | 1 GB | 0.8 GB | 0: no KV binding (`zc build` enforces it) |
| Blob storage | 1 GB | 0.8 GB | size of the ledger store |

- **Cycles** start on the 29th at 00:00 UTC (`free_tier.cycle_anchor_day`). The service was activated on 2026-11-28,
  and Tencent resets from the activation date, so the gateway resets *after* Tencent, never before.
- **Pause, then renew.** When any resource reaches its stop, the gateway pauses itself: chat returns 503 and
  `/v1/usage` shows which resource. It does **not** resume on its own. `POST /v1/renewal-check` (the **Check
  renewal** button on the chat page) resumes it only when a new cycle has started *and* every resource reads below
  its stop. The decision is made in Rust (`crates/zc-core/src/free_tier.rs`).
- Limits may be lowered in `config/policy.json`, never raised: the Rust policy check and Conftest reject a limit
  above the official value, and `zc preflight --online` blocks deploys if the official page stops listing these
  limits.
- `GET /v1/usage` returns all of it as JSON: used, stop, official limit, cycle start and next reset.

### Is it really free?
Measured: `scripts/iac.sh guard` reads the Tencent billing APIs and reports *free plan only, auto-renew off,
month-to-date spend 0*. It runs before every deploy, inside Terraform, and hourly in CI.
Why it stays at 0:
- **Free plan:** Makers Free pauses features when the quota runs out; there is no overage billing.
- **Own cap:** the gateway's ledger stops at 80% of the quota and returns 503 `ZERO_COST_CAPACITY_EXHAUSTED`.
- **Card:** virtual, USD 5 limit, no top-up, Auto Payment off.
- **CAM:** the deployer and auditor keys are explicitly denied every purchase and paid-service API.

Remaining risks:
- If Tencent commercializes Makers pricing, the pricing-drift check blocks **deploys**, and the hourly cost guard deletes the project if any spend appears.
- The counts are the gateway's own (self-metered); Tencent's console (**Usage**) is the authority. The 20% headroom
  covers drift, and when Makers Free itself runs out it pauses features instead of billing.

Details: [docs/RELEASE_GATES.md](docs/RELEASE_GATES.md#billing-threat-model).

## Deploy
Every cloud write goes through `scripts/iac.sh`, which runs the gate first: tests, OPA/Conftest, preflight with
evidence and the official pricing pages, and the live cost guard. Production needs `CONFIRM_ZERO_COST=yes`.
```bash
scripts/deploy.sh check        # what is missing (no cloud calls)
scripts/deploy.sh all          # guardrails (once) → safe preview (chat must be 503) → live preview (one 16-token chat)
CONFIRM_ZERO_COST=yes scripts/deploy.sh production
target/release/zc smoke --base https://zero-cost-serverless-llm.edgeone.dev --mode probe   # 0 tokens
scripts/deploy.sh rollback     # TENCENT_LIVE=0 on preview (re-run production to roll it back too)
scripts/deploy.sh stop         # delete the Makers project now
scripts/gh-secrets.sh          # push CI secrets (never the root key); `evidence` after each re-attestation
```
First-time setup: [docs/REGISTRATION.md](docs/REGISTRATION.md). Day-2 operations: [docs/OPERATIONS.md](docs/OPERATIONS.md).

### CI (`preflight_and_cjeckand_deploy.yml`)
| Trigger | Jobs |
|---|---|
| pull request | `cargo fmt`/`clippy` (native + wasm32), Rust + TS tests, `tsc`, artifact build, OPA/Conftest, ShellCheck, `terraform validate`, gitleaks, trivy, cargo audit, CodeQL for TS and Rust (no secrets) |
| push to `main` | the above, then preflight `--online`, a **preview** deploy and a 0-token probe smoke |
| manual (`workflow_dispatch`) | pick `preview`/`production` and `probe`/`live`/`safe`; production also needs `confirm_zero_cost=yes` |

CI runs are stateless: `infra/terraform/tencent/imports.tf` adopts the existing project by id, so no Terraform state
(which contains the Makers key) is stored anywhere.

## Local development
Requirements: Rust (the toolchain is pinned by `rust-toolchain.toml`, including the `wasm32-unknown-unknown` target; rustup installs it), and Node 24+ (it runs the `.ts` files directly). `npm ci` installs only `typescript` and `@types/node` (dev).
```bash
npm ci --ignore-scripts
npm test                     # cargo test (76) + wasm core build + TypeScript tests (80)
make lint                    # cargo fmt --check, clippy -D warnings, tsc
make policy-test conftest    # OPA + Conftest
cargo build --release -p zc-cli && target/release/zc help
export MOCK_GATEWAY_TOKEN="$(openssl rand -hex 24)"
npm run dev                  # mock gateway at http://127.0.0.1:8787/v1 (TS gateway + wasm core, no cloud calls)
MOCK_PRIMARY=exhausted npm run dev   # simulate Tencent exhaustion → Alibaba mock fallback
GATEWAY_TOKEN=$MOCK_GATEWAY_TOKEN npm run web:dev   # chat page at http://127.0.0.1:8788 against the mock
```

## Endpoints
| Route | Runtime | Notes |
|---|---|---|
| `GET /health` | Cloud Function | Liveness only (a Cloud Function so that no Edge Functions are deployed) |
| `GET /v1/models` | Cloud Function | Lists only models with an admitted route |
| `POST /v1/chat/completions` | Cloud Function | JSON and SSE; tools only on routes that declare them; `thinking` off by default; 503 while paused |
| `GET /v1/usage` | Cloud Function | Every free-tier resource against its stop, the cycle, the pause state (works while paused) |
| `POST /v1/renewal-check` | Cloud Function | Resumes a paused gateway once the free tier has renewed |
| `/internal/daily-check` | Cloud Function (scheduled 03:00 daily) | Evidence expiry and ledger health |

## Layout
- `crates/zc-core/` (Rust): policy and admission, request validation, budget arithmetic, error classification, auth hashing, route planning, strict time parsing
- `crates/zc-wasm/` (Rust → WebAssembly): JSON ABI over zc-core for the Makers functions
- `crates/zc-cli/` (Rust, binary `zc`): `preflight`, `guard` / `emergency-stop`, `smoke`, `build` / `build-wasm`, and the shell helpers
- `src/`, `providers/`, `cloud-functions/` (TypeScript → JavaScript at build time): the Makers runtime. `src/core.ts` is the wasm bridge; `src/free-tier.ts` meters the free tier
- `web/`: the private chat page: `src/app.ts` (compiled by `npm run web:build`), `public/`, the Pages Function proxy `lib/proxy.ts` (Cloudflare Pages + Access; never part of the Makers artifact)
- `scripts/`: `deploy.sh` (staged deploys), `iac.sh` (Terraform driver and gates), `gh-secrets.sh` (CI secrets), `local-mock.ts` and `node-adapter.ts` (local mock gateway)
- `clients/`: agent-app setup and the local failover proxy (`failover-proxy.ts`)
- `config/`: policy, model registry, evidence template, pricing-drift watch list
- `infra/terraform/tencent/`: Makers project, env vars, deployment actions, CI imports; `tencent-guardrails/`: CAM users, deny policy, spend alert; `alibaba/`: why Alibaba is console-only
- `policies/`: Conftest/OPA gate (mirrors `crates/zc-core/src/policy.rs`)
- `tests/`: TypeScript tests of the runtime (through the wasm core). Rust tests live next to the code and in `crates/zc-cli/tests/`
- `docs/`: [architecture](docs/ARCHITECTURE.md), [registration](docs/REGISTRATION.md), [operations](docs/OPERATIONS.md), [release gates and threat model](docs/RELEASE_GATES.md), [sources](docs/SOURCES.md)

## Secrets (all git-ignored, never committed)
| File | Holds |
|---|---|
| `.ignore/gateway-client-token` | client API key (only its hash is deployed) |
| `.ignore/web-client-token` | chat page's gateway token (stored as a Cloudflare Pages secret; only its hash is deployed to Makers) |
| `local.env` | root key (guardrails only; disable it in the console when it's not in use), Makers Models key `permenent_key` |
| `.ignore/deployer.env`, `.ignore/auditor.env` | restricted CAM keys |
| `config/provider-evidence.json` | operator billing attestation |
| `infra/terraform/**/terraform.tfvars`, `*.tfstate` | zone id, and in state, the env var values |

The Makers console's **Settings → API Token** is a separate platform token that this project does not use.

Do not remove a gate just to make a deploy pass. If zero cost cannot be proven, the gateway stays disabled.
