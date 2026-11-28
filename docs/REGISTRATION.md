# Account registration and evidence runbook

Neither provider has an API that reports "this account is on a free plan" or "Free Quota Only is in
effect". The gateway therefore admits a provider only when **an operator** has recorded evidence
from the consoles in `config/provider-evidence.json` (git-ignored). The evidence:

- expires **7 days** after `verified_at`. After that, routing to that provider stops (fail closed). Re-attest weekly.
- is deployed as the `PROVIDER_EVIDENCE_JSON` env var (minified JSON).
- is checked by `npm run preflight -- --online` before any deploy.

Start from `config/provider-evidence.example.json`. Timestamps are ISO-8601 UTC.

---

## A. Tencent Cloud / EdgeOne Makers (primary)

**Do not** add a credit card or any payment method. **Do not** buy Makers Pro or any EdgeOne plan.
Free is "Free forever" and "Features pause when quotas are exhausted". Pro bills overage hourly.

1. Tencent Cloud international account (console.tencentcloud.com). Completing account information is
   fine if Makers requires it. Adding a payment method is not.
2. Open EdgeOne Makers (https://pages.edgeone.ai), activate the **Free** plan, and confirm it under
   *Plan Consumption* on the project list page.
3. Install and link the CLI:
   ```bash
   npm i -g edgeone
   edgeone login --site global
   edgeone makers link            # creates .edgeone/project.json (git-ignored)
   ```
4. Built-in models: pick the model ids you want (format `@makers/<name>`, see
   https://makers.edgeone.link/document/models). The 500,000-token quota is described as a
   *limited-time trial quota shared across all projects*. The policy treats it as **non-renewing**
   (`providers.tencent.quota.renews: false`). Change this only if the console proves a monthly reset.
5. Add each model to **both** lists:
   - `config/policy.json` → `providers.tencent.allowed_models`
   - `config/model-registry.json` → a route `{ "provider": "tencent", "upstream": "@makers/..." }`

   Then set `providers.tencent.enabled: true`.
6. Fill `tencent` in the evidence file:
   | field | value |
   |---|---|
   | `plan` | `"free"`, as shown in Plan Consumption |
   | `payment_method_bound` | `false`, as shown in Billing Center → Payment Method |
   | `auto_renew` | `false` |
   | `pricing_verified_at` | the time you read https://pages.edgeone.ai/pricing |
   | `verified_at` | the time you checked the console |
   | `operator` | who checked |
7. Secrets (never committed):
   ```bash
   TOKEN=$(openssl rand -hex 24); echo "client token: $TOKEN"
   edgeone makers env set GATEWAY_TOKEN_SHA256 "$(printf %s "$TOKEN" | shasum -a 256 | cut -d' ' -f1)"
   edgeone makers env set LEDGER_BACKEND makers-blob
   edgeone makers env set PROVIDER_EVIDENCE_JSON "$(node -e 'process.stdout.write(JSON.stringify(require("./config/provider-evidence.json")))')"
   edgeone makers env set TENCENT_LIVE 0      # stays 0 until Gate 4
   edgeone makers env set AI_GATEWAY_API_KEY <key from the Makers console>
   ```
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
9. Secrets:
   ```bash
   edgeone makers env set ALIBABA_BASE_URL https://<WorkspaceId>.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1
   edgeone makers env set ALIBABA_API_KEY <custom-scoped key>
   edgeone makers env set ALIBABA_LIVE 0      # 1 only after Gate 5
   ```
   Any base URL outside Singapore is rejected in code.

**Do not use** OAuth free calls, Coding Plan / Token Plan, Batch, fine-tuning, deployments,
PAI, Function Compute, ECS or OSS. None of them is covered by the free quota.
