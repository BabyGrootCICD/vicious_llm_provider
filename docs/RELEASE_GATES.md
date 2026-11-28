# Release gates, billing threat model, test matrix

## Go/No-Go gates
Apply the gates in order. If a gate cannot be proven, everything stays disabled.

| # | Gate | How |
|---|---|---|
| 1 | Offline tests and policy gates pass | `npm test`, `make conftest`, `make policy-test` (CI runs all three) |
| 2 | Makers account attestation | Tencent part of `docs/REGISTRATION.md`. `make preflight` passes, including the `--online` pricing-drift check |
| 3 | Preview deploy, nothing live | `make deploy-preview` with `TENCENT_LIVE=0`. Expect `GET /health` → 200, `POST /v1/chat/completions` → 503 `ZERO_COST_CAPACITY_EXHAUSTED`, and `GET /internal/daily-check` → `ledger_configured: true` |
| 4 | Tencent live on a tiny budget | Temporarily set `providers.tencent.quota.tokens` to 5000 and `TENCENT_LIVE=1`. Send a few requests. In the console, the usage delta must be ≤ the ledger (`budget/tencent/lifetime` in Blob). Then restore the quota value |
| 5 | Alibaba (optional) | Alibaba part of `docs/REGISTRATION.md`. Preflight passes per model. Set `ALIBABA_LIVE=1`. Check that Bill Details shows USD 0.00 after one call |
| 6 | Production | `CONFIRM_ZERO_COST=yes make deploy-production` |

Ongoing: re-attest the evidence every 7 days, or the gateway stops routing on its own. Re-run `make preflight` before every deploy.

## Billing threat model
| Threat | Mitigation | Where |
|---|---|---|
| Makers commercialises and the Free plan starts billing overage | Pricing-drift phrase check; never bind a payment method; never buy Pro; Free plan pauses features instead of billing | `config/pricing-watch.json`, `scripts/preflight.js` |
| Makers enforces quotas "leniently" before commercial launch, so usage overshoots | Own ledger capped at 80% of the documented quota; worst-case reservation before each call | `src/budget.js` |
| Makers 500k model tokens turn out to be one-time | `quota.renews: false` (lifetime ledger key) | `config/policy.json` |
| Alibaba Free-quota-only is off or not yet propagated | Per-model evidence; switch must be on for at least 1 h | `src/policy.js` |
| Alibaba free quota expires (90 days) | `expires_at` enforced on every request | `src/policy.js` |
| Alibaba exhausted with switch on | `AllocationQuota.FreeTierOnly` permanently disables that model | `providers/alibaba/model-studio.js`, `src/router.js` |
| Arrears or any billing-looking error | Provider disabled; request fails closed with no fallback | classifiers + router |
| Over-scoped Alibaba key | Evidence must show a custom scope containing only evidenced models | `src/policy.js` |
| Non-Singapore Alibaba endpoint (no free quota) | Base URL allowlist | `providers/alibaba/model-studio.js` |
| Batch, fine-tune, multimodal, or `n>1` requests | Request field allowlist; text-only content; no such code paths | `src/validate.js` |
| Sandbox / Agents consume separate quota | `sandbox: false`; `agents` banned in `edgeone.json` | policy, Rego, preflight |
| Leaked client token | SHA-256 token hashes only; per-token rate limit; ledger cap | `src/auth.js` |
| Ledger unreadable | Deny (`ZERO_COST_BILLING_UNVERIFIED`) | `src/router.js` |
| Concurrent instances race on the ledger | Worst-case reservation plus 20% headroom (Blob has no compare-and-swap) | `src/budget.js` |
| Prompt data in logs | Metadata-only log allowlist | `src/log.js` |

## Test matrix (`npm test`, offline, node:test)
| Area | Cases | File |
|---|---|---|
| Policy | budget > 0, Pro plan, unknown resource, sandbox, auto-enable, region, weakened forbidden list, fallback flags, routing order, exhaustion code | `tests/policy.test.js` |
| Admission | missing/stale/future evidence, live flags, allowlist, payment method, auto-renew, arrears, propagation, expiry, key scope | `tests/policy.test.js` |
| Router | primary ok; quota → fallback; fallback without evidence → 503; refusal → no switch; billing → stop; FreeTierOnly → model disabled; ledger missing/unreadable; 80% cap; retry bound; circuit breaker; capability match | `tests/router.test.js` |
| HTTP | auth 401, policy invalid 503, JSON and SSE shapes, partial stream not retried, validation 400, 413, 429, 405, metadata-only logs, `/v1/models` filtering, health, daily check | `tests/handlers.test.js` |
| Providers | Alibaba/Tencent error classification, Singapore URL allowlist, error-body parsing, SSE passthrough, network failure | `tests/providers.test.js` |
| Units | token hashing, rate limiter, budget, Blob adapter, validation normalisation, SSE metering, body limit, failover-proxy ledger | `tests/units.test.js` |
| Preflight | exits 1 without evidence; passes only with fresh evidence and matching pricing pages; drift detection | `tests/preflight.test.js` |
| Rego | good policy, budget > 0, Pro, unknown resource, agents | `policies/zero_cost_test.rego` (`make policy-test`) |
