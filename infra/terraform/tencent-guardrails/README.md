# Terraform: Tencent guardrails (run once, root key)

Tencent refuses every write API, and even billing reads, until a card is bound (`AuthFailure.UnauthorizedOperation … system policy not verify`).
After a card is bound, **nothing on Tencent's side caps spending**: the "budget" is an alert only. This stack
and the cost guard make paying impossible for every key this repo uses, and keep spend at exactly 0. The card's own limit is the hard
backstop for everything else.

## Layers (outermost first)
| # | Control | Stops | Where |
|---|---|---|---|
| 1 | **Capped virtual/prepaid card** (limit ≤ USD 5, no auto top-up) | The absolute worst case, including mistakes made with the root key or in the console | Your bank or card issuer; recorded in evidence; enforced by `crates/zc-core/src/policy.rs` |
| 2 | **Makers Free plan**: "Features pause when quotas are exhausted" | Usage overage | Tencent (verified by the cost guard every run) |
| 3 | **Deployer / auditor CAM users** with allow-lists + **explicit deny** on plan purchase/upgrade/renew/quota APIs, paid compute/storage/network/AI services, `cam:*` and `sts:AssumeRole` | This repo or its keys buying anything. Explicit deny wins even if a broad policy is attached later | `main.tf` |
| 4 | **Root key only for this stack.** The Makers stack refuses to run without the deployer key | Accidental use of root | `scripts/iac.sh` |
| 5 | **Cost guard** (auditor key, read-only): every plan is `plan-free` with auto-renew off, zones are on free plans, **month-to-date bill = 0**; any API error fails | Drift and unexpected charges. It runs before every plan/apply/deploy (also inside Terraform's gate) | `zc guard` (`crates/zc-cli/src/cost_guard.rs`) |
| 6 | **Hourly kill switch** (GitHub Actions): on guard FAIL, deletes the Makers project through the Makers API | Ongoing consumption after drift | `.github/workflows/cost-guard.yml` |
| 7 | Budget alert at ≥ 0.01 | You find out | `tencentcloud_billing_budget` |
| 8 | Gateway ledger capped at 80% of free quota | Quota exhaustion | `crates/zc-core/src/budget.rs` |

## Steps
1. Get a **virtual or prepaid card with a hard limit of USD 5 or less** (the USD 1.00 pre-authorization needs ≥ 1) and no auto top-up. Bind it under *Complete Account Information*.
2. Record it in `config/provider-evidence.json` → `tencent`:
   ```json
   "payment_method_bound": true,
   "payment_card": { "type": "virtual", "spend_limit_usd": 2, "auto_top_up": false, "verified_at": "<now, ISO-8601>" }
   ```
   Preflight rejects any other card shape: an ordinary credit card, a limit above `billing.payment_card.max_limit_usd`, or auto top-up turned on.
3. `cp terraform.tfvars.example terraform.tfvars`, then `scripts/iac.sh guardrails-init && scripts/iac.sh guardrails-apply`.
   This writes `.ignore/deployer.env` and `.ignore/auditor.env` (mode 600).
4. `scripts/iac.sh guard`: this must print `COST GUARD PASS`.
5. Optional but recommended: push the repo (private is fine) and add the repo secrets `ZC_AUDITOR_SECRET_ID/KEY`,
   `ZC_DEPLOYER_SECRET_ID/KEY` and `ZC_MAKERS_ZONE_ID` to turn on the hourly kill switch.
6. **Disable the root API key** in CAM → API Key Management. Recreate it only if you need to change the guardrails.

## Limits
- The root account and the console can still buy things by hand. Layer 1 (the card limit) is what bounds that.
- Tencent bills can lag. The guard treats an unready bill as FAIL, which can block a deploy early in a month. That is intended.
- CAM action names come from the official SDKs. If CAM rejects one when `apply` runs, fix the name; do not delete the statement.
