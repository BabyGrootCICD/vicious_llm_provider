# Architecture

```
Agent app / CLI ──► https://zero-cost-serverless-llm.edgeone.dev/v1
   (optional: clients/failover-proxy.js locally, used only when the gateway is unreachable)
                │
                ▼
Tencent EdgeOne Makers (Free plan): the ONLY deployed infrastructure
  edge-functions/health.js                 GET  /health
  cloud-functions/v1/models.js             GET  /v1/models
  cloud-functions/v1/chat/completions.js   POST /v1/chat/completions
  cloud-functions/internal/daily-check.js  scheduled 03:00 daily (edgeone.json)
  Blob store "zero-cost-ledger"            token ledger + kill switches
        │ src/gateway.js → auth → validate/normalise → router
        │ router: admission (policy + evidence) → disabled? → breaker → budget reserve → call
        ├─► 1. Tencent Makers Models  LIVE   ai-gateway.edgeone.link/v1, @makers/deepseek-v4-flash
        └─► 2. Alibaba Model Studio   DISABLED (Singapore, Free Quota Only, inference only)
        all routes denied/exhausted → 503 ZERO_COST_CAPACITY_EXHAUSTED
        billing unknown             → 503 ZERO_COST_BILLING_UNVERIFIED (no fallback)
```

## Order of priorities
Zero cost comes first, then model capability, then availability. If a provider changes its free policy, the gateway stops serving.

## Request normalisation (`src/validate.js`)
Everything is checked against an allowlist; an unknown field returns 400, so no cost-bearing option can reach a provider.
| Input | Upstream |
|---|---|
| `thinking` absent | `thinking: {type: "disabled"}`, from `limits.default_thinking`. DeepSeek V4 reasoning roughly doubles token use (measured: 47 vs 8 tokens) |
| `thinking: {type: "enabled"\|"disabled"}` | passed through (client opt-in per request) |
| `max_tokens` / `max_completion_tokens` | clamped to `limits.max_output_tokens` (2048); agents asking for 32k are clamped, not rejected |
| `user`, `metadata`, `store` | dropped (agent SDK bookkeeping) |
| `n` | must be 1 |
| `messages` | text content only; at most 256 |
| `tools` | at most 32 function tools; only on routes with `capabilities.tools` |
| `stream: true` | `stream_options.include_usage` forced on so the ledger sees real usage |

## Deployment pipeline
```
scripts/deploy.sh  (check → guardrails → safe → live → production; ci mode for GitHub Actions)
  └─ scripts/iac.sh  gate: npm test → OPA/Conftest → preflight --online (evidence, pricing pages) → cost guard
       └─ scripts/build-makers.js → build/makers/  (runtime files, bundled evidence,
       │                                          vendored node_modules/@edgeone/pages-blob)
       └─ terraform apply  (deployer CAM key only; data.external.preflight gate inside the plan)
            └─ action tencentcloud_makers_deployment  dist_type="Zip", env Preview|Production
  └─ scripts/smoke.js  safe (chat must be 503) | probe (0 tokens) | live (one 16-token chat + stream)
```
- The Makers upload build runs **no install step**, so the Blob SDK is vendored into the artifact.
- CI is stateless: `infra/terraform/tencent/imports.tf` imports the existing project by `existing_project_id`, so no state file (which contains the Makers key) is stored anywhere.
- Kill switch: `.github/workflows/cost-guard.yml` runs hourly. On FAIL it deletes the Makers project through the Makers API (`ap-singapore` region).

## Module map
| File | Responsibility |
|---|---|
| `config/policy.json` | Zero-cost policy (custom schema), limits, `default_thinking` |
| `config/model-registry.json` | Public model id → ordered upstream routes and capabilities |
| `src/policy.js` | `validatePolicy`, `admitProvider` (evidence: plan, card, `auto_payment`, freshness) |
| `src/router.js` | primary_then_fallback routing and failure classification |
| `src/budget.js` | Token ledger (80% cap) and persistent kill switches |
| `src/validate.js` | Request allowlist and normalisation (above) |
| `src/auth.js` | Hashed bearer tokens, rate limit |
| `src/http.js` | Error envelope, body reader (stream/ArrayBuffer/string chunks), body limit, SSE metering |
| `src/gateway.js` | Handlers; catch-all turns crashes into a JSON 500 `gateway_internal_error` |
| `src/runtime.js` | Builds deps from `context.env`; lazy Blob SDK; fail-closed defaults |
| `providers/*` | OpenAI-compatible adapters plus error classifiers; mock |
| `scripts/preflight.js` | Deploy gate (evidence plus live pricing-drift check); `--terraform` mode feeds the Terraform gate |
| `scripts/cost-guard.js` | Billing APIs: free plan, auto-renew off, month-to-date spend 0; `emergencyStop()` |
| `scripts/build-makers.js` | Stages `build/makers/` and vendors the pinned Blob SDK |
| `scripts/iac.sh` | Terraform driver: gate → init/plan/apply/deploy/status/destroy; `ZC_AUTO_APPROVE=1` in CI |
| `scripts/deploy.sh` | Staged deploys with smoke tests and auto-rollback |
| `scripts/smoke.js` | Post-deploy tests (safe / probe / live) |
| `scripts/gh-secrets.sh` | Pushes CI secrets and variables from local git-ignored files |
| `infra/terraform/tencent/` | Makers project, env vars, deployment actions, `imports.tf` |
| `infra/terraform/tencent-guardrails/` | Deployer/auditor CAM users, explicit-deny policy, spend alert (root key, once) |
| `policies/*.rego` | Conftest gate mirroring `validatePolicy` |

## Failure semantics
| Upstream outcome | Action |
|---|---|
| Success (including refusal / `content_filter`) | Return it; never switch providers |
| `quota_exhausted` (Tencent 429, Alibaba `FreeTierOnly`) | Next route; FreeTierOnly also disables that model permanently |
| `unavailable` (5xx, network, throttling) | One bounded retry, then the next route; circuit breaker |
| `billing` (402, arrears, unexplained 403) | Disable the provider; 503; **no fallback** |
| `client_error` (400) | Return 400; no fallback |
| Stream broke after bytes were sent | Terminate; no retry; keep the full reservation |
| Gateway exception | JSON 500 `gateway_internal_error` (name + short message, no prompt data) |

## Design limits
- Cloud Functions instances are ephemeral, so the breaker and rate limiter are per instance. The ledger and kill switches are shared through Blob.
- Blob has no compare-and-swap, so concurrent requests can race. Worst-case reservation plus 20% headroom absorbs this.
- The Blob SDK (`@edgeone/pages-blob`, pinned) exists only in the build artifact. Tests and the local mock have no dependencies. If it fails to load, the ledger is null and every live call is denied.
- After a fresh deployment, Edge Functions (`/health`) go live a little after Cloud Functions; `smoke.js` retries.
