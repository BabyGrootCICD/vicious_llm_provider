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
| Whenever you like | Token usage | Makers console → Usage; `scripts/iac.sh guard` (= `target/release/zc guard`) |

If the evidence goes stale, the gateway stops routing on its own (`ZERO_COST_BILLING_UNVERIFIED`) and preflight blocks deploys. That is the intended fail-closed behavior, not an outage to work around.

## Token budget
- The account quota is 500,000 Makers model tokens, shared across all projects, and possibly one-time. The gateway ledger stops at **400,000** (80%).
- Usage so far (2026-11-29): about 1.5k tokens (smoke tests plus a few manual calls).
- Reasoning is off by default (`limits.default_thinking: "disabled"`). Measured: the same prompt costs 47 tokens with reasoning and 8 without. Clients can opt in per request with `"thinking":{"type":"enabled"}`.
- When the cap is hit, every chat returns 503 `ZERO_COST_CAPACITY_EXHAUSTED`. Nothing is billed. Do **not** raise `providers.tencent.quota.tokens` above the documented quota.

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
| 503 `ZERO_COST_CAPACITY_EXHAUSTED` | Quota cap reached, provider disabled, or `TENCENT_LIVE=false`. Check the Usage tab and `/v1/models` |
| 503 `ZERO_COST_BILLING_UNVERIFIED` | Evidence stale or the ledger is unreadable. Re-attest and redeploy. Right after a code change, check that `src/runtime.ts` still imports `@edgeone/pages-blob` with a literal specifier (`zc build` refuses otherwise) |
| `/health` 404 right after a deploy | Edge Functions go live a little after Cloud Functions; `zc smoke` retries for 60 s |
| Every route 404 / "site does not exist" | Production was never deployed, or `dist_type` is not `Zip` |
| 401 | Wrong or missing bearer token (`.ignore/gateway-client-token`) |
| 400 `Unsupported field` | The client sent a field outside the allowlist in `crates/zc-core/src/validate.rs` (cost safety); add it only if it cannot spend money |
| Long replies with `reasoning_content` | The client sent `thinking: enabled`, or `limits.default_thinking` was changed |
| CI preflight fails | Evidence older than 7 days → re-attest, then `scripts/gh-secrets.sh evidence` |

## Tooling (`zc`)
`scripts/*.sh` build `target/release/zc` (Rust) automatically. Run it yourself with `cargo build --release -p zc-cli`; `target/release/zc help` lists the commands.
After changing anything in `crates/zc-core` or `crates/zc-wasm`, run `npm run build:wasm`. This re-embeds the wasm core that the TypeScript runtime and tests load. `npm test` does it for you.
