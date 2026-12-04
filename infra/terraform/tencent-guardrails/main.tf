# Guardrails: least-privilege identities + an explicit DENY on everything that can cost money.
# CAM evaluates explicit deny before allow, so even if someone later attaches a broad policy
# (for example AdministratorAccess) to these users, plan purchases and paid services stay blocked.
#
# Action names were taken from the official SDKs (teo v20220901, makers v20261113).

locals {
  # Everything the Makers Terraform stack + deployment action needs. Nothing else.
  deployer_actions = [
    "makers:CreateProject",
    "makers:DescribeProjects",
    "makers:ModifyProject",
    "makers:DeleteProject",
    "makers:DescribeProjectEnvs",
    "makers:ModifyProjectEnvs",
    "makers:DeleteProjectEnvs",
    "makers:CreateDeployment",
    "makers:DescribeDeployments",
    "makers:DescribeDeploymentLog",
    "makers:DescribeCosTempToken",
    "makers:DescribeEnvironments",
    "teo:DescribeZones",
    "teo:DescribePlans",
  ]

  # Read-only: what scripts/cost-guard.js calls.
  auditor_actions = [
    "teo:DescribePlans",
    "teo:DescribeZones",
    "finance:DescribeBillSummaryByProduct", # CAM service for the billing API is "finance" (verified 2026-11-28)
    "makers:DescribeProjects",
    "makers:DescribeDeployments",
  ]

  # Explicitly denied for BOTH users, whatever else is attached.
  spend_deny_actions = [
    # EdgeOne plan purchase / upgrade / renewal / quota top-ups / paid zones
    "teo:CreatePlan",
    "teo:CreatePlanForZone",
    "teo:UpgradePlan",
    "teo:RenewPlan",
    "teo:IncreasePlanQuota",
    "teo:ModifyPlan",
    "teo:BindZoneToPlan",
    "teo:CreateZone",
    # Makers custom domains are not needed (preset domain is used)
    "makers:CreateZoneCustomDomain",
    "makers:ModifyZoneCustomDomainEnv",
    # Paid compute / storage / network / AI services: never used by this project
    "cvm:*", # also covers CBS disks (CAM has no "cbs" service; verified 2026-11-28)
    "lighthouse:*",
    "tke:*",
    "scf:*",
    "cdb:*",
    "clb:*",
    "cdn:*",
    "vpc:*",
    "tione:*",
    "hunyuan:*",
    "cos:PutBucket",
    # No privilege escalation
    "cam:*",
    "sts:AssumeRole",
  ]

  policy = {
    deployer = { allow = local.deployer_actions, description = "Makers project/env/deploy only (zero-cost gateway)" }
    auditor  = { allow = local.auditor_actions, description = "Read-only plans/zones/bill for the cost guard" }
  }
}

resource "tencentcloud_cam_policy" "allow" {
  for_each    = local.policy
  name        = "${var.name_prefix}-${each.key}-allow"
  description = each.value.description
  document = jsonencode({
    version   = "2.0"
    statement = [{ effect = "allow", action = each.value.allow, resource = ["*"] }]
  })
}

resource "tencentcloud_cam_policy" "deny_spend" {
  name        = "${var.name_prefix}-deny-spend"
  description = "Explicit deny: plan purchases/upgrades/renewals and all paid services"
  document = jsonencode({
    version   = "2.0"
    statement = [{ effect = "deny", action = local.spend_deny_actions, resource = ["*"] }]
  })
}

# Programmatic-only users (no console login). Secrets land in local state and are exported
# by scripts/iac.sh to .ignore/{deployer,auditor}.env (mode 600).
resource "tencentcloud_cam_user" "this" {
  for_each      = local.policy
  name          = "${var.name_prefix}-${each.key}"
  remark        = "zero-cost-serverless-llm ${each.key} (managed by terraform)"
  console_login = false
  use_api       = true
  force_delete  = true
}

resource "tencentcloud_cam_user_policy_attachment" "allow" {
  for_each  = local.policy
  user_name = tencentcloud_cam_user.this[each.key].name
  policy_id = tencentcloud_cam_policy.allow[each.key].id
}

resource "tencentcloud_cam_user_policy_attachment" "deny_spend" {
  for_each  = local.policy
  user_name = tencentcloud_cam_user.this[each.key].name
  policy_id = tencentcloud_cam_policy.deny_spend.id
}

# Tripwire (notification only): any actual spend >= 0.01 in a month.
resource "tencentcloud_billing_budget" "any_spend_alert" {
  count = var.enable_billing_alert ? 1 : 0

  budget_name  = "${var.name_prefix}-any-spend"
  budget_note  = "Zero-cost project: any spend at all is an incident."
  cycle_type   = "MONTH"
  period_begin = var.billing_alert_period_begin
  period_end   = var.billing_alert_period_end
  plan_type    = "FIX"
  budget_quota = "1.00"
  bill_type    = "BILL"
  fee_type     = "REAL_COST"

  warn_json {
    warn_type       = "ACTUAL"
    cal_type        = "ABS"
    threshold_value = "0.01"
  }
}
