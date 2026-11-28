# Release gates, billing threat model, test matrix

## Go/No-Go gates
Apply the gates in order. If a gate cannot be proven, everything stays disabled.

| # | Gate | How | Status |
|---|---|---|---|
| 1 | Offline tests and policy gates pass | `npm test`, `make policy-test conftest` (CI runs all of them plus ShellCheck, `terraform validate`, gitleaks, trivy, CodeQL) | ✅ 170 tests, OPA 7/7, Conftest 78/78 |
| 1b | Guardrails | Capped virtual card bound, Auto Payment off, `scripts/deploy.sh guardrails`; `scripts/iac.sh guard` prints PASS. Then disable the root API key | ✅ 2026-11-28 (root key: disable it) |
| 2 | Makers account attestation | Tencent part of [REGISTRATION.md](REGISTRATION.md); `scripts/deploy.sh check` and preflight `--online` pass | ✅ 2026-11-28; re-attest by 2026-12-05 |
| 3 | Preview with the model off | `scripts/deploy.sh safe`: `/health` 200, chat 401 without a token, `/v1/models` empty, chat 503 `ZERO_COST_CAPACITY_EXHAUSTED` | ✅ |
| 4 | Preview live, tiny spend | `scripts/deploy.sh live`: one 16-token chat plus one stream; the console usage delta must match the reported `usage`. Auto-rollback on failure | ✅ 49 tokens |
| 5 | Alibaba (optional) | Alibaba part of [REGISTRATION.md](REGISTRATION.md); preflight passes per model; `alibaba_live=true`; Bill Details shows USD 0.00 after one call | ⛔ not started (disabled) |
| 6 | Production | `CONFIRM_ZERO_COST=yes scripts/deploy.sh production`, then `smoke.js --mode probe` | ✅ 2026-11-28 |

Ongoing: see [OPERATIONS.md](OPERATIONS.md). Re-attest the evidence every 7 days, or the gateway stops routing on its own.

## Billing threat model
| Threat | Mitigation | Where |
|---|---|---|
| Tencent requires a card before any write API | Only a capped virtual/prepaid card (≤ USD 5, no auto top-up) is accepted by policy and evidence; that limit is the hard worst case | `config/policy.json`, `src/policy.js` |
| Auto Payment deducts charges from the card | Evidence must say `auto_payment: false`; admission and `deploy.sh check` refuse otherwise | `src/policy.js`, `scripts/deploy.sh` |
| A key used by this repo buys a plan or a paid service | Deployer/auditor CAM users with allowlists plus an **explicit deny** (plan purchase/upgrade/renew/quota, paid compute/storage/AI, `cam:*`); the root key is used only for the guardrails stack | `infra/terraform/tencent-guardrails` |
| Unnoticed spend or plan drift | Cost guard (plan free, auto-renew off, month-to-date bill = 0, API error = fail) runs in every gate and inside Terraform; an hourly workflow deletes the Makers project on FAIL | `scripts/cost-guard.js`, `.github/workflows/cost-guard.yml` |
| Makers commercialises and the Free plan starts billing overage | Pricing-drift phrase check blocks deploys; never buy Pro; Free plan pauses features instead of billing; hourly cost guard | `config/pricing-watch.json`, `scripts/preflight.js` |
| Makers enforces quotas "leniently" before commercial launch, so usage overshoots | Own ledger capped at 80% of the documented quota; worst-case reservation before each call | `src/budget.js` |
| Makers 500k model tokens turn out to be one-time | `quota.renews: false` (lifetime ledger key) | `config/policy.json` |
| Hidden reasoning tokens drain the quota | `thinking` disabled by default; clients opt in per request | `src/validate.js`, `limits.default_thinking` |
| Agents request huge outputs | `max_tokens` clamped to 2048; at most 256 messages | `src/validate.js` |
| Alibaba Free-quota-only is off or not yet propagated | Per-model evidence; switch must have been on for at least 1 h | `src/policy.js` |
| Alibaba free quota expires (90 days) | `expires_at` enforced on every request | `src/policy.js` |
| Alibaba exhausted with switch on | `AllocationQuota.FreeTierOnly` permanently disables that model | `providers/alibaba/model-studio.js`, `src/router.js` |
| Arrears or any billing-looking error | Provider disabled; request fails closed with no fallback | classifiers + router |
| Over-scoped Alibaba key | Evidence must show a custom scope containing only evidenced models | `src/policy.js` |
| Non-Singapore Alibaba endpoint (no free quota) | Base URL allowlist | `providers/alibaba/model-studio.js` |
| Batch, fine-tune, multimodal, or `n>1` requests | Request field allowlist; text-only content; no such code paths | `src/validate.js` |
| Sandbox / Agents consume separate quota | `sandbox: false`; `agents` banned in `edgeone.json` | policy, Rego, preflight |
| Leaked client token | SHA-256 token hashes only; per-token rate limit (30/min); ledger cap; rotate (see OPERATIONS) | `src/auth.js` |
| Leaked CI secrets (public repo) | PR jobs get no secrets; root key never uploaded; deploy jobs gated by environments; gitleaks over full history, trivy, CodeQL | `.github/workflows/preflight_and_cjeckand_deploy.yml` |
| Terraform state leaks the Makers key | State is local and git-ignored; CI is stateless (`imports.tf`) | `infra/terraform/tencent` |
| Makers platform "API Token" (console Settings) | Not used; delete any you create | [OPERATIONS.md](OPERATIONS.md) |
| Ledger unreadable | Deny (`ZERO_COST_BILLING_UNVERIFIED`) | `src/router.js` |
| Concurrent instances race on the ledger | Worst-case reservation plus 20% headroom (Blob has no compare-and-swap) | `src/budget.js` |
| Prompt data in logs | Metadata-only log allowlist | `src/log.js` |

## Test matrix (`npm test`: 170 tests, offline, node:test)
| Area | Cases | File |
|---|---|---|
| Policy | budget > 0, Pro plan, unknown resource, sandbox, auto-enable, region, weakened forbidden list, fallback flags, routing order, exhaustion code, `default_thinking` value; shipped config | `tests/policy.test.js` |
| Admission | missing/stale/future evidence, live flags, allowlist, payment card, `auto_payment`, auto-renew, arrears, propagation, expiry, key scope | `tests/policy.test.js` |
| Router | primary ok; quota → fallback; fallback without evidence → 503; refusal → no switch; billing → stop; FreeTierOnly → model disabled; ledger missing/unreadable; 80% cap; retry bound; circuit breaker; capability match | `tests/router.test.js` |
| HTTP | auth 401, policy invalid 503, JSON and SSE shapes, partial stream not retried, validation 400, 413, 429, 405, metadata-only logs, `/v1/models` filtering, health, daily check | `tests/handlers.test.js` |
| Providers | Alibaba/Tencent error classification, Singapore URL allowlist, error-body parsing, SSE passthrough, network failure | `tests/providers.test.js` |
| Units | hashing, rate limiter, budget, Blob adapter, normalisation (clamp, dropped fields, `thinking` default/opt-in), body chunk types, crash → 500, SSE metering, failover-proxy ledger | `tests/units.test.js` |
| Preflight | exits 1 without evidence; passes only with fresh evidence and matching pricing pages; drift detection | `tests/preflight.test.js` |
| Cost guard | plan/auto-renew/spend checks, API error = fail, `ap-singapore` Makers region, emergency stop | `tests/cost-guard.test.js` |
| Smoke | safe/probe/live expectations, health retry | `tests/smoke.test.js` |
| IaC | artifact contents and vendored dependency, evidence bundling, Terraform external-data protocol, no zone/plan/paid resources, no auto-deploy triggers, wrapper gates | `tests/iac.test.js`; `terraform validate` in CI |
| Rego | good policy, budget > 0, Pro, unknown resource, agents, `maxDuration` | `policies/zero_cost_test.rego` |
