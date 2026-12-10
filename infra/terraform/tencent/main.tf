# Zero-cost Makers stack. Creates ONLY:
#   - tencentcloud_makers_project       (Free-plan Makers project, code uploaded by action)
#   - tencentcloud_makers_project_envs  (runtime env vars)
# It never creates EdgeOne zones, plans, domains, COS buckets, CVM/GPU, or anything billable.
# It runs with the DEPLOYER key from infra/terraform/tencent-guardrails (never the root key);
# that key is explicitly denied every plan-purchase and paid-service API.

locals {
  repo_root = abspath("${path.module}/../../..")
  policy    = jsondecode(file("${local.repo_root}/config/policy.json"))

  gate_ok       = data.external.preflight.result.ok == "true"
  artifact_path = abspath("${path.module}/${var.artifact_path}")

  # Values that are empty are simply not written.
  runtime_env = {
    GATEWAY_TOKEN_SHA256 = var.gateway_token_sha256
    LEDGER_BACKEND       = "makers-blob"
    TENCENT_LIVE         = var.tencent_live ? "1" : "0"
    AI_GATEWAY_BASE_URL  = var.ai_gateway_base_url
    AI_GATEWAY_API_KEY   = var.ai_gateway_api_key
    STUDIO_LIVE          = var.studio_live ? "1" : "0"
    STUDIO_BASE_URL      = var.studio_base_url
    STUDIO_API_KEY       = var.studio_api_key
    MODAL_LIVE           = var.modal_live ? "1" : "0"
    MODAL_BASE_URL       = var.modal_base_url
    MODAL_API_KEY        = var.modal_api_key
    ALIBABA_LIVE         = var.alibaba_live ? "1" : "0"
    ALIBABA_BASE_URL     = var.alibaba_base_url
    ALIBABA_API_KEY      = var.alibaba_api_key
  }
}

# ---------------------------------------------------------------------------
# Gate: the same Rust preflight as `zc preflight --online` (policy, registry,
# edgeone.json, fresh evidence, live official pricing pages). Any failure makes
# every plan/apply fail before a single cloud write.
# ---------------------------------------------------------------------------
data "external" "preflight" {
  program = ["${local.repo_root}/target/release/zc", "preflight", "--terraform", "--online", "--root", local.repo_root]
}

resource "terraform_data" "zero_cost_gate" {
  input = data.external.preflight.result.ok

  lifecycle {
    precondition {
      condition     = local.gate_ok
      error_message = "Zero-cost preflight FAILED (${data.external.preflight.result.failed}). Nothing will be created. Run `npm run preflight -- --online` for details."
    }
    precondition {
      condition     = local.policy.billing.maximum_usd == 0 && local.policy.billing.maximum_lifetime_usd == 0 && local.policy.infrastructure.required_plan == "free"
      error_message = "config/policy.json is not a zero-cost, Free-plan policy."
    }
    precondition {
      condition     = !var.tencent_live || local.policy.providers.tencent.enabled
      error_message = "tencent_live=true requires providers.tencent.enabled=true in config/policy.json."
    }
    precondition {
      condition     = !var.studio_live || (local.policy.providers.studio.enabled && var.studio_base_url != "" && var.studio_api_key != "")
      error_message = "studio_live=true requires providers.studio.enabled=true plus studio_base_url and studio_api_key."
    }
    precondition {
      condition     = !var.modal_live || (local.policy.providers.modal.enabled && var.modal_base_url != "" && var.modal_api_key != "")
      error_message = "modal_live=true requires providers.modal.enabled=true plus modal_base_url and modal_api_key."
    }
    precondition {
      condition     = !var.alibaba_live || (local.policy.providers.alibaba.enabled && var.alibaba_base_url != "" && var.alibaba_api_key != "")
      error_message = "alibaba_live=true requires providers.alibaba.enabled=true plus alibaba_base_url and alibaba_api_key."
    }
  }
}

resource "tencentcloud_makers_project" "this" {
  zone_id         = var.makers_zone_id
  name            = var.project_name
  channel         = "Custom"
  area            = var.area
  code_provider   = "Upload"
  node_js_version = var.node_js_version

  depends_on = [terraform_data.zero_cost_gate]
}

resource "tencentcloud_makers_project_envs" "this" {
  zone_id    = var.makers_zone_id
  project_id = tencentcloud_makers_project.this.project_id

  # Map keys iterate in sorted order, which keeps the list order stable
  # (the provider recreates entries when their order changes).
  env_vars = [
    for k, v in local.runtime_env : {
      key     = k
      value   = v
      comment = "managed by terraform (zero-cost-serverless-llm)"
      env     = ["Production", "Preview"]
    } if v != ""
  ]

  depends_on = [terraform_data.zero_cost_gate]
}

data "tencentcloud_makers_deployments" "recent" {
  zone_id    = var.makers_zone_id
  project_id = tencentcloud_makers_project.this.project_id
  order_by   = "CreatedOn"
  order_type = "Desc"
}
