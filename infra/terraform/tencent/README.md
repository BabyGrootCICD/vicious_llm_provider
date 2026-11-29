# Terraform: Tencent EdgeOne Makers (Free plan)

Provider: `tencentcloudstack/tencentcloud ~> 1.83.46`. Requires Terraform ≥ 1.16 (for actions).

| Object | Kind | Purpose |
|---|---|---|
| `data.external.preflight` + `terraform_data.zero_cost_gate` | gate | Runs `target/release/zc preflight --terraform --online` (Rust). If it fails, every plan and apply fails before any cloud write |
| `tencentcloud_makers_project.this` | resource | Makers project (`channel=Custom`, `code_provider=Upload`, `area=overseas`) |
| `tencentcloud_makers_project_envs.this` | resource | Runtime env vars (token hashes, live flags, provider keys) |
| `action.tencentcloud_makers_deployment.preview` / `.production` | action | Uploads `build/makers/` and starts a build. Runs **only** when invoked explicitly |
| `data.tencentcloud_makers_deployments.recent` | data | Deployment history (`scripts/iac.sh status`) |

**Never created:** EdgeOne zones or plans (creating a zone can purchase a plan), custom domains, COS, CVM/GPU, or any paid add-on. The Makers zone comes from activating the Free plan in the console. Pass its ID in as `makers_zone_id`.

## Credentials
This stack runs **only with the deployer key** created by [`../tencent-guardrails`](../tencent-guardrails/README.md).
That key may only use the Makers project/env/deploy APIs and is explicitly denied every plan-purchase and paid-service API.
`scripts/iac.sh` refuses to run this stack with the root key.

Secrets are read without being executed, from git-ignored mode-600 files:
`.ignore/deployer.env`, `.ignore/auditor.env` (both written by `guardrails-apply`), `local.env` (Makers Models key
`permenent_key`, optional `ALIBABA_API_KEY`), and `.ignore/gateway-client-token` (only its SHA-256 is deployed).
Variables already exported in your shell take precedence.

## Usage (always through the wrapper, which runs the gates)
```bash
scripts/iac.sh guardrails-apply            # once, root key: deployer/auditor users + deny policy
scripts/iac.sh init
scripts/iac.sh plan
scripts/iac.sh apply                       # project + env vars (deployer key, full gate incl. cost guard)
scripts/iac.sh deploy-preview              # gates → build/makers → Preview deployment
CONFIRM_ZERO_COST=yes scripts/iac.sh deploy-production
scripts/iac.sh status                      # recent deployments
scripts/iac.sh destroy                     # tear down
```

## Notes
- **State holds secrets.** Env var values (API keys) are stored in `terraform.tfstate`. It is local and git-ignored; keep it at mode 0600.
- Makers env values are limited to 1000 characters, so operator evidence is **bundled into the artifact** (`src/evidence.generated.ts`) by `zc build`, not passed as an env var. Re-attest evidence every 7 days and redeploy, or routing stops (fail closed).
- Each deployment uses Makers Free build quota. Deploy deliberately.
