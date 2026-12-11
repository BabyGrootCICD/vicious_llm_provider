# Architecture

```
Agent app / CLI ──► https://zero-cost-serverless-llm.edgeone.dev/v1
   (optional: clients/failover-proxy.ts locally, used only when the gateway is unreachable)
                │
                ▼
Tencent EdgeOne Makers (Free plan): the ONLY deployed infrastructure (JavaScript emitted from TypeScript)
  cloud-functions/health.ts                GET  /health
  cloud-functions/v1/models.ts             GET  /v1/models
  cloud-functions/v1/chat/completions.ts   POST /v1/chat/completions
  cloud-functions/v1/usage.ts              GET  /v1/usage           (free-tier meters, cycle, pause state)
  cloud-functions/v1/renewal-check.ts      POST /v1/renewal-check   (resume after the cycle renews)
  cloud-functions/internal/daily-check.ts  scheduled 03:00 daily (edgeone.json)
  Blob store "zero-cost-ledger"            token ledger, free-tier counters, pause flag, kill switches
        │ src/gateway.ts → count execution → auth → pause check → validate/normalise → router
        │      every decision ──► src/core.ts ──► Rust zc-core compiled to WebAssembly
        │ router: plan_routes (registry, order, capabilities, admission) → disabled? → breaker → budget reserve → call
        ├─► 1. Tencent Makers Models  LIVE   ai-gateway.edgeone.link/v1, @makers/deepseek-v4-flash
        └─► 2. Alibaba Model Studio   DISABLED (Singapore, Free Quota Only, inference only)
        all routes denied/exhausted → 503 ZERO_COST_CAPACITY_EXHAUSTED
        billing unknown             → 503 ZERO_COST_BILLING_UNVERIFIED (no fallback)
```

## Languages: Rust wherever the platform allows, TypeScript where it doesn't
| Layer | Language | Why |
|---|---|---|
| Decision core (`crates/zc-core`): policy validation, admission/evidence, request validation and normalisation, budget arithmetic, error classification, token hashing, route planning | **Rust** | Pure logic. Runs natively in `zc` and as **WebAssembly** (`crates/zc-wasm`, about 200 KB) inside the Makers Cloud Functions, so the gateway and the tooling cannot disagree |
| Tooling (`crates/zc-cli`, binary `zc`): preflight, cost guard + kill switch, smoke tests, artifact build, shell helpers | **Rust** | Local and CI only, so it can be a native binary |
| Function entry points, request/response and SSE streaming, Blob ledger I/O, provider `fetch`, breaker, rate limiter (`src/*.ts`, `providers/*.ts`, `cloud-functions/`) | **TypeScript** → JavaScript | Makers Cloud Functions run Node.js 20 (no Rust runtime) and Edge Functions are JavaScript-only. The upload runs no build step, so `zc build` emits JS with `tsc` |
| Local hosts (`scripts/local-mock.ts`, `scripts/node-adapter.ts`, `clients/failover-proxy.ts`) | **TypeScript** | They host the same TypeScript gateway (and the same wasm core) as Makers |
| Glue (`scripts/*.sh`), IaC (`infra/terraform`), policy-as-code (`policies/*.rego`) | Bash, HCL, Rego | Unchanged |

There is no JavaScript source in the repository: `crates/zc-cli/tests/repo.rs` enforces this. JavaScript only exists as `tsc` output in `build/makers/` and in the vendored `@edgeone/pages-blob`.

### WebAssembly boundary (`crates/zc-wasm`, `src/core.ts`)
- No wasm-bindgen. The module exports `zc_alloc`, `zc_free` and `zc_call(op, json) -> (ptr << 32 | len)`. Arguments and results are JSON. Results are always `{"ok":true,"result":…}` or `{"ok":false,"error":…}`.
- The bytes are embedded as base64 in `src/core.wasm.generated.ts` (`zc embed-wasm`; git-ignored), so the module survives any bundling. It is compiled synchronously on cold start.
- Only `TENCENT_LIVE` and `ALIBABA_LIVE` cross the boundary. Provider keys never do.
- A failed load or call throws `CoreError`. An invalid policy disables inference (503); a crash in a request becomes a JSON 500. A core failure never results in "allow".

## Order of priorities
Zero cost comes first, then model capability, then availability. If a provider changes its free policy, the gateway stops serving.

## Request normalisation (`crates/zc-core/src/validate.rs`)
Everything is checked against an allowlist. An unknown field returns 400, so no cost-bearing option can reach a provider.
| Input | Upstream |
|---|---|
| `thinking` absent | `thinking: {type: "disabled"}`, from `limits.default_thinking`. DeepSeek V4 reasoning roughly doubles token use (measured: 47 vs 8 tokens) |
| `thinking: {type: "enabled"\|"disabled"}` | Passed through (client opt-in per request) |
| `max_tokens` / `max_completion_tokens` | Clamped to `limits.max_output_tokens` (2048). Agents asking for 32k are clamped, not rejected. `null` means the default |
| `user`, `metadata`, `store` | Dropped (agent SDK bookkeeping) |
| `n` | Must be 1 |
| `messages` | Text content only; at most 256 |
| `tools` | At most 32 function tools; only on routes with `capabilities.tools` |
| `stream: true` | `stream_options.include_usage` forced on, so the ledger sees real usage |

## Deployment pipeline
```
scripts/deploy.sh  (check → guardrails → safe → live → production; ci mode for GitHub Actions)
  └─ scripts/iac.sh  gate: cargo test + TS tests → OPA/Conftest → zc preflight --online (evidence, pricing pages) → cost guard
       └─ zc build → build/makers/
       │     1. cargo build -p zc-wasm --target wasm32-unknown-unknown, embed as base64
       │     2. tsc -p tsconfig.build.json (JavaScript for Node 20 / V8)
       │     3. config/policy.json, config/model-registry.json, edgeone.json, bundled evidence
       │     4. vendored node_modules/@edgeone/pages-blob (exact pin), then a layout check (no .ts, tests, docs, infra)
       └─ terraform apply  (deployer CAM key only; data.external.preflight runs `zc preflight --terraform`)
            └─ action tencentcloud_makers_deployment  dist_type="Zip", env Preview|Production
  └─ zc smoke  safe (chat must be 503) | probe (0 tokens) | live (one 16-token chat + stream)
```
- The Makers upload build runs **no install step**, so the Blob SDK is vendored into the artifact.
- CI is stateless: `infra/terraform/tencent/imports.tf` imports the existing project by `existing_project_id`, so no state file (which contains the Makers key) is stored anywhere.
- Kill switch: `.github/workflows/cost-guard.yml` runs `zc guard --kill` hourly. On FAIL it deletes the Makers project through the Makers API (`ap-singapore` region).
- The toolchains are pinned: `rust-toolchain.toml` (Rust 1.100.0 plus the wasm32 target), `package-lock.json` (typescript 7.0.2 and @types/node, dev only) and `Cargo.lock`.

## Module map
| File | Responsibility |
|---|---|
| `config/policy.json` | Zero-cost policy (custom schema), limits, `default_thinking` |
| `config/model-registry.json` | Public model id → ordered upstream routes and capabilities |
| `crates/zc-core/src/policy.rs` | `validate_policy`, `admit_provider` (evidence: plan, card, `auto_payment`, freshness), `parse_evidence` |
| `crates/zc-core/src/validate.rs` | Request allowlist and normalisation (above) |
| `crates/zc-core/src/budget.rs` | Ledger keys, 80% caps, reserve/settle decisions, kill-switch keys, token estimate |
| `crates/zc-core/src/classify.rs` | Tencent/Alibaba error classification, error-code extraction, Singapore URL allowlist |
| `crates/zc-core/src/auth.rs` | SHA-256 token hashes, bearer parsing, constant-time comparison |
| `crates/zc-core/src/routes.rs` | Registry lookup, policy route order, capability match, `plan_routes`, `servable_models`, `daily_report` |
| `crates/zc-core/src/time.rs` | Strict ISO-8601 parsing (no zone-less or garbage dates; see SOURCES) |
| `crates/zc-wasm/src/lib.rs` | JSON op dispatch and the wasm ABI |
| `crates/zc-cli/src/*.rs` | `zc`: `preflight.rs`, `cost_guard.rs` + `tencent.rs` (TC3 signing), `smoke.rs`, `build.rs`, `util.rs` |
| `src/core.ts` | Typed wasm bridge |
| `src/router.ts` | I/O orchestration: ledger, kill switches, breaker, budget, provider calls, fallback rules |
| `src/gateway.ts` | Handlers; catch-all turns crashes into a JSON 500 `gateway_internal_error` |
| `src/http.ts` | Error envelope, body reader (stream/ArrayBuffer/string chunks), body limit, SSE metering |
| `src/budget.ts` | Ledger storage (Blob adapter, memory store) around the Rust decisions |
| `src/runtime.ts` | Builds deps from `context.env`; lazy Blob SDK; fail-closed defaults |
| `providers/*.ts` | OpenAI-compatible `fetch` adapter (classification in Rust); mock provider |
| `scripts/iac.sh`, `scripts/deploy.sh`, `scripts/gh-secrets.sh` | Terraform driver and gates, staged deploys, CI secrets (all call `target/release/zc`) |
| `infra/terraform/tencent/` | Makers project, env vars, deployment actions, `imports.tf` |
| `infra/terraform/tencent-guardrails/` | Deployer/auditor CAM users, explicit-deny policy, spend alert (root key, once) |
| `policies/*.rego` | Conftest gate mirroring `validate_policy` |

## Failure semantics
| Upstream outcome | Action |
|---|---|
| Success (including refusal / `content_filter`) | Return it; never switch providers |
| `quota_exhausted` (Tencent 429, Alibaba `FreeTierOnly`) | Next route; FreeTierOnly also disables that model permanently |
| `unavailable` (5xx, network, throttling) | One bounded retry, then the next route; circuit breaker |
| `billing` (402, arrears, unexplained 403) | Disable the provider; 503; **no fallback** |
| `client_error` (400) | Return 400; no fallback |
| Stream broke after bytes were sent | Terminate; no retry; keep the full reservation |
| Gateway or core exception | JSON 500 `gateway_internal_error` (name + short message, no prompt data) |

## Design limits
- Cloud Functions instances are ephemeral, so the breaker and rate limiter are per instance. The ledger and kill switches are shared through Blob.
- Blob has no compare-and-swap, so concurrent requests can race. Worst-case reservation plus 20% headroom absorbs this.
- The Blob SDK (`@edgeone/pages-blob`, pinned) exists only in the build artifact. Tests and the local mock do not need it. If it fails to load, the ledger is null and every live call is denied.
- No Edge Functions are deployed (edge executions are 0 under the free-tier policy); `/health` is a Cloud Function. `zc smoke` still retries `/health` for a short while after a deploy.
- The private chat page (`web/`) runs on Cloudflare Pages behind Cloudflare Access and calls this gateway through a Pages Function; it is not part of the Makers project.
