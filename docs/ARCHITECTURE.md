# Architecture

```
Agent CLI ──► [clients/failover-proxy.js]  (optional, local; only when the gateway is unreachable)
                │
                ▼
Tencent EdgeOne Makers (Free plan): the ONLY deployed infrastructure
  edge-functions/health.js                 GET  /health
  cloud-functions/v1/models.js             GET  /v1/models
  cloud-functions/v1/chat/completions.js   POST /v1/chat/completions
  cloud-functions/internal/daily-check.js  scheduled daily (edgeone.json)
  Blob store "zero-cost-ledger"            token ledger + kill switches
        │ src/gateway.js → auth → validate → router
        │ router: admission (policy + evidence) → disabled? → breaker → budget reserve → call
        ├─► 1. Tencent Makers Models  (ai-gateway.edgeone.link/v1, OpenAI-compatible)
        └─► 2. Alibaba Model Studio   (Singapore, Free Quota Only, inference only)
        all routes denied/exhausted → 503 ZERO_COST_CAPACITY_EXHAUSTED
        billing unknown             → 503 ZERO_COST_BILLING_UNVERIFIED (no fallback)
```

## Order of priorities
Zero cost comes first, then model capability, then availability. If a provider changes its free policy, the gateway stops serving.

## Module map
| File | Responsibility |
|---|---|
| `config/policy.json` | Zero-cost policy (custom schema, not provider syntax) |
| `config/model-registry.json` | Public model id → ordered upstream routes and capabilities |
| `src/policy.js` | `validatePolicy`, `admitProvider` (evidence checks) |
| `src/router.js` | primary_then_fallback routing and failure classification |
| `src/budget.js` | Token ledger (80% cap) and persistent kill switches |
| `src/validate.js` | Request allowlist and normalisation |
| `src/auth.js` | Hashed bearer tokens, rate limit |
| `src/http.js` | Error envelope, body limit, SSE metering |
| `src/runtime.js` | Builds deps from `context.env`; lazy Blob SDK; fail-closed defaults |
| `providers/*` | OpenAI-compatible adapters plus error classifiers; mock |
| `scripts/preflight.js` | Deployment gate (evidence plus live pricing-drift check); `--terraform` mode feeds the Terraform gate |
| `scripts/build-makers.js` | Stages `build/makers/` (runtime files, bundled evidence, pinned Blob SDK) |
| `scripts/iac.sh` | Terraform driver: gate → init/plan/apply/deploy/status/destroy |
| `infra/terraform/tencent/` | Makers project, env vars, spend alert, deployment actions |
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

## Design limits
- Cloud Functions instances are ephemeral, so the breaker and rate limiter are per instance. The ledger and kill switches are shared through Blob.
- Blob has no compare-and-swap, so concurrent requests can race. Worst-case reservation plus 20% headroom absorbs this.
- The Blob SDK (`@edgeone/pages-blob`, pinned) is a dependency only of the build artifact (`scripts/build-makers.js`), installed by the Makers build. Tests and the local mock have no dependencies. If it fails to load, the ledger is null and every live call is denied.
