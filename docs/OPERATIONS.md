# Operations (day 2)

The deployment this document assumes is Makers project `zero-cost-serverless-llm` (Free plan, `ap-singapore` API region).
Production is `https://zero-cost-serverless-llm.edgeone.dev`.

## Recurring tasks
| When | Task | Command / place |
|---|---|---|
| Every ≤ 7 days (next: **2026-12-05**) | Re-attest billing evidence: Plan = Free, Auto Payment **Not enabled**, card still virtual ≤ USD 5, month bill 0 | Edit `verified_at` (and `payment_card.verified_at`) in `config/provider-evidence.json`, then `scripts/gh-secrets.sh evidence` and `CONFIRM_ZERO_COST=yes scripts/deploy.sh production` |
| Before every deploy | Gates run automatically | `scripts/iac.sh gate` (manually) |
| Hourly (CI) | Cost guard; on FAIL it deletes the Makers project | `.github/workflows/cost-guard.yml` |
| Daily 03:00 (Makers schedule) | Evidence expiry and ledger health | `/internal/daily-check` |
| Whenever you like | Free-tier usage | Chat page meters; `GET /v1/usage`; Makers console → Usage (the authority); `scripts/iac.sh guard` (= `target/release/zc guard`) |
| After a pause, once the cycle resets (29th, 00:00 UTC) | Resume the gateway | **Check renewal** on the chat page, or `POST /v1/renewal-check` |

If the evidence goes stale, the gateway stops routing on its own (`ZERO_COST_BILLING_UNVERIFIED`) and preflight blocks deploys. That is the intended fail-closed behavior, not an outage to work around.

## Free-tier budget
- Policy: the official limits page (https://pages.edgeone.ai/document/limits-and-quotas, read 2026-12-04), in
  `config/policy.json` → `free_tier`. Each resource stops at 80% of its free limit: model tokens 400k / 500k a month,
  Cloud Function executions 800k / 1M a month, Edge Function executions 2.4M / 3M a month (none deployed),
  KV 0.8 / 1 GB (not used), Blob 0.8 / 1 GB.
- Cycles start on the 29th at 00:00 UTC (`free_tier.cycle_anchor_day`), one day after the service was activated
  (2026-11-28), so the gateway resets after Tencent, never before. If the console shows a different reset date, set
  the anchor to the day after it.
- The counts are self-metered. Every Cloud Function call (including 401s) adds one execution. The Makers console
  **Usage** tab is the authority, so compare them now and then.
- When a stop is reached, the gateway pauses itself (ledger key `disabled/free-tier`). Chat returns 503
  `ZERO_COST_CAPACITY_EXHAUSTED` naming the resource. `/v1/usage` keeps working. Nothing resumes automatically:
  after the reset, **Check renewal** (or `POST /v1/renewal-check`) clears the pause, and only if the new cycle has
  started and every resource is below its stop.
- The old lifetime token counter (`budget/tencent/lifetime`) is carried once into the first cycle's counter. This
  overcounts, which is the safe direction.
- Usage so far (2026-11-29): about 1.5k tokens (smoke tests plus a few manual calls).
- Reasoning is off by default (`limits.default_thinking: "disabled"`). Measured: the same prompt costs 47 tokens with reasoning and 8 without. Clients can opt in per request with `"thinking":{"type":"enabled"}`.
- When the cap is hit, every chat returns 503 `ZERO_COST_CAPACITY_EXHAUSTED`. Nothing is billed. Limits can be lowered in `free_tier.resources`, never raised above the official values (the Rust policy check and Conftest reject it).

## Cloud Studio GPU (studio/)
- The free GPU workspace has **no API** and is **billed past 10,000 min/month**. Only
  `studio/watchdog.py` inside it enforces the 8,000-minute cap and the 10-minute idle stop.
- Chat page status = gateway ledger (`GET /v1/studio/usage`). Every few days compare it with the
  Cloud Studio console: the page must show **at least** the console's minutes.
- Turn it off entirely: `studio_live = false` (Terraform) and stop the workspace in the console.
- Any month-to-date spend still trips the hourly cost guard (account-wide), which deletes the
  Makers project; it cannot stop the workspace, so stop that in the console.
- See [studio/README.md](../studio/README.md) for setup, rebuild and the checks to do by hand once.

## Modal GPU (modal_llm/)
- Paid only from the Starter **$30/month** credit (UTC month). Hard stop: Modal workspace budget
  ≤ $30 and spend limit $0 (dashboard). The app refuses GPU work at $24 metered
  (`GET <modal api>/usage`), answering 503 `modal_budget_exhausted` → the gateway falls back.
- Every few days compare `modal billing summary` with `/usage`: `usd_used` must be **≥** Modal's.
- Turn it off: `modal app stop zc-uncensored` and/or `modal_live = false` (Terraform).
- See [modal_llm/README.md](../modal_llm/README.md).

## Deploy, roll back, stop
```bash
scripts/deploy.sh check                          # prerequisites + evidence freshness
scripts/deploy.sh live                           # redeploy preview with the model on, ~100-token smoke
CONFIRM_ZERO_COST=yes scripts/deploy.sh production
target/release/zc smoke --base https://zero-cost-serverless-llm.edgeone.dev --mode probe   # 0 tokens
target/release/zc smoke --base https://zero-cost-serverless-llm.edgeone.dev --mode live    # ~100 tokens
scripts/deploy.sh rollback                       # TENCENT_LIVE=0 on preview; then re-run production
scripts/deploy.sh stop                           # delete the Makers project (emergency)
scripts/iac.sh status                            # recent deployments
```
In GitHub: Actions → `preflight-check-deploy` → *Run workflow* → target `production`, smoke `probe`, `confirm_zero_cost=yes`.

## Rotating credentials
| Credential | Rotate by |
|---|---|
| Gateway client token | `openssl rand -hex 24 > .ignore/gateway-client-token`, `CONFIRM_ZERO_COST=yes scripts/deploy.sh production` (only the hash is deployed), `scripts/gh-secrets.sh`, update your agent apps |
| Makers Models key | Create a new key in Makers → Models, put it in `local.env` as `permenent_key`, redeploy, `scripts/gh-secrets.sh`, delete the old key |
| Deployer / auditor CAM keys | Re-run `scripts/iac.sh guardrails-apply` with the root key (enable it only for this), then `scripts/gh-secrets.sh` |
| Root key | Keep it **disabled** in CAM; enable it only for the guardrails stack |
| Makers console "API Token" (Settings) | Not used by this project. Delete any you created |

## Troubleshooting
| Symptom | Cause / fix |
|---|---|
| 503 `ZERO_COST_CAPACITY_EXHAUSTED` | Paused on a free-tier stop (the message names the resource; `GET /v1/usage` shows `paused`), provider disabled, or `TENCENT_LIVE=false`. After the reset: `POST /v1/renewal-check` |
| 503 `ZERO_COST_BILLING_UNVERIFIED` | Evidence stale or the ledger is unreadable. Re-attest and redeploy. Right after a code change, check that `src/runtime.ts` still imports `@edgeone/pages-blob` with a literal specifier (`zc build` refuses otherwise) |
| `/health` 404 right after a deploy | Functions can take a moment to go live after a deploy; `zc smoke` retries for 60 s |
| Every route 404 / "site does not exist" | Production was never deployed, or `dist_type` is not `Zip` |
| 401 | Wrong or missing bearer token (`.ignore/gateway-client-token`) |
| 400 `Unsupported field` | The client sent a field outside the allowlist in `crates/zc-core/src/validate.rs` (cost safety); add it only if it cannot spend money |
| Long replies with `reasoning_content` | The client sent `thinking: enabled`, or `limits.default_thinking` was changed |
| CI preflight fails | Evidence older than 7 days → re-attest, then `scripts/gh-secrets.sh evidence` |

## Tooling (`zc`)
`scripts/*.sh` build `target/release/zc` (Rust) automatically. Run it yourself with `cargo build --release -p zc-cli`; `target/release/zc help` lists the commands.
After changing anything in `crates/zc-core` or `crates/zc-wasm`, run `npm run build:wasm`. This re-embeds the wasm core that the TypeScript runtime and tests load. `npm test` does it for you.
