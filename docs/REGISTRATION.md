# Account registration and evidence runbook

Neither provider has an API that reports "this account is on a free plan" or "Free Quota Only is in
effect". The gateway therefore admits a provider only when **an operator** has recorded evidence
from the consoles in `config/provider-evidence.json` (git-ignored). The evidence:

- expires **7 days** after `verified_at`. After that, routing to that provider stops (fail closed). Re-attest weekly.
- is bundled into the deploy artifact by `zc build` (`PROVIDER_EVIDENCE_JSON` env var overrides it).
- is checked by `zc preflight --online` before any deploy.

Start from `config/provider-evidence.example.json`. Timestamps are ISO-8601 UTC.

---

## A. Tencent Cloud / EdgeOne Makers (primary)

**Do not** buy Makers Pro or any EdgeOne plan. Free is "Free forever" and "Features pause when quotas are exhausted"; Pro bills overage hourly.
Tencent blocks every write API until a card is bound. Bind **only a virtual or prepaid card with a hard limit of USD 5 or less
and no auto top-up**, then follow [infra/terraform/tencent-guardrails](../infra/terraform/tencent-guardrails/README.md).
That stack creates the deployer and auditor CAM users, the explicit spend-deny policy, the cost guard and the kill switch.

1. Tencent Cloud international account (console.tencentcloud.com). Completing account information is
   fine if Makers requires it. Adding a payment method is not.
2. Open EdgeOne Makers (https://pages.edgeone.ai), activate the **Free** plan, and confirm it under
   *Plan Consumption* on the project list page.
3. Copy the **Makers zone ID** (`zone-…`) from the console into
   `infra/terraform/tencent/terraform.tfvars`. Create a least-privilege **CAM sub-user** API key for
   Terraform (see `infra/terraform/tencent/README.md`). The `edgeone` CLI login is not needed.
4. Built-in models: pick the model ids you want (format `@makers/<name>`, see
   https://makers.edgeone.link/document/models). The official limits page
   (https://pages.edgeone.ai/document/limits-and-quotas, read 2026-12-04) lists **500,000 tokens/month** for
   built-in models, shared across all projects, along with the other free-edition limits. These limits are the
   policy (`config/policy.json` → `free_tier`). Set `free_tier.cycle_anchor_day` to the day after you activated
   Makers, so the gateway's monthly reset never comes before Tencent's.
5. Add each model to **both** lists:
   - `config/policy.json` → `providers.tencent.allowed_models`
   - `config/model-registry.json` → a route `{ "provider": "tencent", "upstream": "@makers/..." }`

   Then set `providers.tencent.enabled: true`.
6. Fill `tencent` in the evidence file:
   | field | value |
   |---|---|
   | `plan` | `"free"`, as shown in Plan Consumption |
   | `payment_method_bound` | `false`, or `true` plus `payment_card` `{type: virtual/prepaid, spend_limit_usd ≤ 5, auto_top_up: false, verified_at}` |
   | `auto_payment` | `false`: Billing Center → Account Info → Auto Payment must show **Not enabled** |
   | `auto_renew` | `false` |
   | `pricing_verified_at` | the time you read https://pages.edgeone.ai/pricing |
   | `verified_at` | the time you checked the console |
   | `operator` | who checked |
7. Local secrets (all git-ignored, mode 600). Only the **hash** of the client token is deployed:
   ```bash
   openssl rand -hex 24 > .ignore/gateway-client-token && chmod 600 .ignore/gateway-client-token
   echo 'permenent_key=<Makers console -> Models -> API key>' >> local.env   # Makers Models key
   npm ci --ignore-scripts        # typescript (dev only); Rust is pinned by rust-toolchain.toml
   scripts/deploy.sh check        # lists anything still missing (incl. cargo, wasm32 target, tsc), no cloud calls
   scripts/deploy.sh all          # guardrails (root key, once) -> safe preview -> live preview
   CONFIRM_ZERO_COST=yes scripts/deploy.sh production
   scripts/gh-secrets.sh          # CI secrets/variables (never the root key)
   ```
   Notes:
   - The Makers API is only served in region `ap-singapore`; the scripts pin it.
   - The Makers console **Settings → API Token** is a different (platform) token. It is not needed; delete it if you created one.
   - Evidence is bundled into the deploy artifact by `zc build` (Makers env values are limited to 1000 chars), so re-attesting means editing `config/provider-evidence.json` and redeploying (see [OPERATIONS.md](OPERATIONS.md)).
8. Follow `docs/RELEASE_GATES.md`, starting at Gate 1.

## B. Alibaba Cloud Model Studio (fallback, optional)

The fallback is **temporary by design**. Free quota is about 1M tokens per model and lasts 90 days from
activation (or from model release, if later). It is never reissued, and only the **Singapore** region has it.
Several popular models (the qwen-max/plus/turbo, qwen3.x, deepseek-v4 and kimi-k3 families) lost their free quotas
in Oct–Nov 2026. Use only the models your console lists with a free-quota bar.

1. Use a **dedicated** international account (alibabacloud.com) that runs no other products. Arrears
   from any product blocks all model calls, and it is also a billing risk. If activation requires a payment
   method, stop and reassess: the hard limit then rests entirely on the per-model switch.
2. Activate Model Studio in **Singapore (ap-southeast-1)**. Write down the activation date.
3. *Free Quota* page: for every model you will use, record its remaining tokens and expiry date.
4. Turn on **Free quota only** for each of those models. Record the time. Wait at least 1 hour; the policy
   enforces this because the switch takes time to propagate.
5. Create an API key with **Custom** permissions that can call **exactly** those models (at most 30)
   and nothing else.
6. Take a screenshot of the Free Quota page showing the switches on. Store it outside git (for example
   under `evidence/`, which is git-ignored) and record its hash: `shasum -a 256 evidence/alibaba-free-quota.png`.
7. Fill `alibaba` in the evidence file. Add one `models[]` entry per model: `free_tokens` (remaining
   tokens), `expires_at`, `free_quota_only_enabled_at`, `key_scope: "custom"`, `key_models`, and `screenshot_sha256`.
8. Add the models to `providers.alibaba.allowed_models` and to the registry routes, then set
   `providers.alibaba.enabled: true`.
9. Set `alibaba_base_url = "https://<WorkspaceId>.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"` in
   terraform.tfvars and `export TF_VAR_alibaba_api_key=<custom-scoped key>`. Keep `alibaba_live = false` until Gate 5.
   A base URL outside Singapore is rejected by Terraform validation and again in code.
   The API key itself is created in the console: no IaC can scope a key to specific models
   (see `infra/terraform/alibaba/README.md`).

**Do not use** OAuth free calls, Coding Plan / Token Plan, Batch, fine-tuning, deployments,
PAI, Function Compute, ECS or OSS. None of them is covered by the free quota.
