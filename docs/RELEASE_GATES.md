# Release gates, billing threat model, test matrix

## Go/No-Go gates
Apply the gates in order. If a gate cannot be proven, everything stays disabled.

| # | Gate | How | Status |
|---|---|---|---|
| 1 | Offline tests and policy gates pass | `npm test` (Rust + TS), `make lint policy-test conftest` (CI also runs ShellCheck, `terraform validate`, gitleaks, trivy, cargo audit, CodeQL for TS and Rust) | ✅ 170 tests, OPA 7/7, Conftest 78/78 |
| 1b | Guardrails | Capped virtual card bound, Auto Payment off, `scripts/deploy.sh guardrails`; `scripts/iac.sh guard` prints PASS. Then disable the root API key | ✅ 2026-11-28 (root key: disable it) |
| 2 | Makers account attestation | Tencent part of [REGISTRATION.md](REGISTRATION.md); `scripts/deploy.sh check` and preflight `--online` pass | ✅ 2026-11-28; re-attest by 2026-12-05 |
| 3 | Preview with the model off | `scripts/deploy.sh safe`: `/health` 200, chat 401 without a token, `/v1/models` empty, chat 503 `ZERO_COST_CAPACITY_EXHAUSTED` | ✅ |
| 4 | Preview live, tiny spend | `scripts/deploy.sh live`: one 16-token chat plus one stream; the console usage delta must match the reported `usage`. Auto-rollback on failure | ✅ 49 tokens |
| 5 | Alibaba (optional) | Alibaba part of [REGISTRATION.md](REGISTRATION.md); preflight passes per model; `alibaba_live=true`; Bill Details shows USD 0.00 after one call | ⛔ not started (disabled) |
| 6 | Production | `CONFIRM_ZERO_COST=yes scripts/deploy.sh production`, then `zc smoke --mode probe` | ✅ 2026-11-28 |

Ongoing: see [OPERATIONS.md](OPERATIONS.md). Re-attest the evidence every 7 days, or the gateway stops routing on its own.

## Billing threat model
| Threat | Mitigation | Where |
|---|---|---|
| Tencent requires a card before any write API | Only a capped virtual/prepaid card (≤ USD 5, no auto top-up) is accepted by policy and evidence; that limit is the hard worst case | `config/policy.json`, `crates/zc-core/src/policy.rs` |
| Auto Payment deducts charges from the card | Evidence must say `auto_payment: false`; admission and `deploy.sh check` refuse otherwise | `crates/zc-core/src/policy.rs`, `scripts/deploy.sh` |
| A key used by this repo buys a plan or a paid service | Deployer/auditor CAM users with allowlists plus an **explicit deny** (plan purchase/upgrade/renew/quota, paid compute/storage/AI, `cam:*`); the root key is used only for the guardrails stack | `infra/terraform/tencent-guardrails` |
| Unnoticed spend or plan drift | Cost guard (plan free, auto-renew off, month-to-date bill = 0, API error = fail) runs in every gate and inside Terraform; an hourly workflow deletes the Makers project on FAIL | `zc guard` (`crates/zc-cli/src/cost_guard.rs`), `.github/workflows/cost-guard.yml` |
| Makers commercialises and the Free plan starts billing overage | Pricing-drift phrase check blocks deploys; never buy Pro; Free plan pauses features instead of billing; hourly cost guard | `config/pricing-watch.json`, `zc preflight` (`crates/zc-cli/src/preflight.rs`) |
| Makers enforces quotas "leniently" before commercial launch, so usage overshoots | Own ledger capped at 80% of the documented quota; worst-case reservation before each call | `crates/zc-core/src/budget.rs` |
| Usage of any free-tier resource exceeds the official free limits | Every resource (tokens, Cloud/Edge executions, KV, Blob) is metered against 80% of the official limit per cycle; the gateway pauses itself and resumes only by an explicit renewal check after the reset; limits above the official values are rejected; no Edge Functions or KV may be deployed | `crates/zc-core/src/free_tier.rs`, `src/free-tier.ts`, `policies/zero_cost.rego`, `zc build` |
| Hidden reasoning tokens drain the quota | `thinking` disabled by default; clients opt in per request | `crates/zc-core/src/validate.rs`, `limits.default_thinking` |
| Agents request huge outputs | `max_tokens` clamped to 2048; at most 256 messages | `crates/zc-core/src/validate.rs` |
| Alibaba Free-quota-only is off or not yet propagated | Per-model evidence; switch must have been on for at least 1 h | `crates/zc-core/src/policy.rs` |
| Alibaba free quota expires (90 days) | `expires_at` enforced on every request | `crates/zc-core/src/policy.rs` |
| Alibaba exhausted with switch on | `AllocationQuota.FreeTierOnly` permanently disables that model | `crates/zc-core/src/classify.rs`, `src/router.ts` |
| Arrears or any billing-looking error | Provider disabled; request fails closed with no fallback | classifiers + router |
| Over-scoped Alibaba key | Evidence must show a custom scope containing only evidenced models | `crates/zc-core/src/policy.rs` |
| Non-Singapore Alibaba endpoint (no free quota) | Base URL allowlist | `crates/zc-core/src/classify.rs` |
| Batch, fine-tune, multimodal, or `n>1` requests | Request field allowlist; text-only content; no such code paths | `crates/zc-core/src/validate.rs` |
| Sandbox / Agents consume separate quota | `sandbox: false`; `agents` banned in `edgeone.json` | policy, Rego, preflight |
| Leaked client token | SHA-256 token hashes only; per-token rate limit (30/min); ledger cap; rotate (see OPERATIONS) | `crates/zc-core/src/auth.rs` |
| Leaked CI secrets (public repo) | PR jobs get no secrets; root key never uploaded; deploy jobs gated by environments; gitleaks over full history, trivy, CodeQL | `.github/workflows/preflight_and_cjeckand_deploy.yml` |
| Terraform state leaks the Makers key | State is local and git-ignored; CI is stateless (`imports.tf`) | `infra/terraform/tencent` |
| Makers platform "API Token" (console Settings) | Not used; delete any you create | [OPERATIONS.md](OPERATIONS.md) |
| Ledger unreadable | Deny (`ZERO_COST_BILLING_UNVERIFIED`) | `src/router.ts` |
| Concurrent instances race on the ledger | Worst-case reservation plus 20% headroom (Blob has no compare-and-swap) | `crates/zc-core/src/budget.rs` |
| Prompt data in logs | Metadata-only log allowlist | `src/log.ts` |

## Test matrix (`npm test` = `cargo test` + wasm build + `node --test`; offline)
| Area | Cases | Where |
|---|---|---|
| Policy (Rust) | budget > 0, Pro plan, unknown resource, sandbox, auto-enable, region, weakened forbidden list, fallback flags, routing order, exhaustion code, card rules, `default_thinking`; shipped config | `crates/zc-core/src/policy/tests.rs` |
| Admission (Rust) | missing/stale/future evidence, clock skew, live flags, allowlist, payment card, `auto_payment`, auto-renew, arrears, propagation, expiry, key scope, screenshot hash | `crates/zc-core/src/policy/tests.rs` |
| Validation, budget, classify, auth, routes, time (Rust) | clamp, dropped fields, `thinking` default/opt-in, needs; 80% caps, keys, reserve/settle, estimate; Tencent/Alibaba classifiers, Singapore URLs, error codes; hashing, bearer parsing; route order, capability mismatch, servable models, daily report; strict ISO-8601 | `crates/zc-core/src/*.rs` |
| wasm ABI (Rust) | envelope, unknown op, bad JSON, missing args, dispatch | `crates/zc-wasm/src/lib.rs` |
| Cost guard + kill switch (Rust) | plan/auto-renew/spend checks, overview sums, API error = fail, no network without creds, right hosts/actions, `ap-singapore`, emergency stop scope; TC3 signature equals the former JS signer's reference vector | `crates/zc-cli/src/cost_guard.rs`, `tencent.rs` |
| Preflight (Rust) | blocks without evidence; passes only online with fresh evidence and matching pricing pages; card bound → cost guard mandatory; spend blocks; drift detection; Terraform external protocol | `crates/zc-cli/src/preflight.rs` |
| Smoke (Rust) | safe/probe/live against correct and opposite gateways, https only, health retry, registry model | `crates/zc-cli/src/smoke.rs` |
| Shell helpers (Rust) | tfvars `set-live`, deployment ids, preview state, evidence checklist, version compare | `crates/zc-cli/src/util.rs` |
| Repository / IaC (Rust) | Terraform manages no zones/plans/paid resources, Zip upload, Rust preflight gate, guardrail deny list, iac.sh gating, root key never on the Makers stack, no `node -e`/`.js` in scripts, evidence placeholder null, **no JavaScript sources** | `crates/zc-cli/tests/repo.rs` |
| Router (TS + wasm) | primary ok; quota → fallback; fallback without evidence → 503; refusal → no switch; billing → stop; FreeTierOnly → model disabled; ledger missing/unreadable; 80% cap; retry bound; circuit breaker; capability match | `tests/router.test.ts` |
| HTTP (TS + wasm) | auth 401, policy invalid 503, JSON and SSE shapes, partial stream not retried, validation 400, 413, 429, 405, metadata-only logs, `/v1/models` filtering, health, daily check | `tests/handlers.test.ts` |
| Providers (TS + wasm) | error classification through the core, Singapore URL allowlist, error-body parsing, SSE passthrough, network failure | `tests/providers.test.ts` |
| Units / runtime (TS + wasm) | hashing, rate limiter, budget storage, Blob adapter, normalisation, body chunk types, crash → 500, SSE metering, failover-proxy ledger; evidence resolution; core loads, errors never allow, secrets never cross | `tests/units.test.ts`, `tests/runtime.test.ts` |
| Rego | good policy, budget > 0, Pro, unknown resource, agents, `maxDuration` | `policies/zero_cost_test.rego` |
| Build (CI) | `zc build` emits JS + embedded wasm and passes the layout check | `checks` job |

### Rust port parity (2026-11-29)
Before the JavaScript was deleted, a differential run compared the old JS decision functions (git `js_version`) with the wasm core on 5,289 inputs. The inputs set every leaf of the shipped policy and of the evidence to about 30 values, and also covered about 50 chat bodies, the classifiers, the URL allowlist and the error codes. The results matched except for these deliberate changes:
- **The old JS was fail-open on garbage timestamps**: V8's `Date.parse("ap-southeast-1")` returns a date, so the JS admitted Alibaba with `free_quota_only_enabled_at = "ap-southeast-1"`. Rust accepts only strict ISO-8601 (with a zone).
- 12 malformed policies (for example `forbidden: true`) crashed the JS validator. Rust rejects them.
- `max_tokens: null` now means "use the default" (some SDKs send it). The JS returned 400.
- `estimate_tokens` on unvalidated non-integer `max_tokens` (unreachable after validation; the JS concatenated strings).

Live parity:
- `zc guard` and the old `cost-guard.js` both returned PASS against the real billing API.
- The Rust/TS build passed `zc smoke --mode live` on a Makers **preview** (2026-11-29): health, 401, model listed, chat and stream. The chat used 12 tokens (49 before `thinking` was disabled). The first attempt failed closed because of the bundler import (see SOURCES); the auto-rollback worked.
