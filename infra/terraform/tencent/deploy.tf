# Deployments are Terraform *actions*: they never run on a plain `terraform apply`.
# They run only when invoked explicitly, which scripts/iac.sh does after all gates pass:
#   terraform apply -invoke=action.tencentcloud_makers_deployment.preview
#
# Defence in depth: `terraform apply -invoke` may skip unrelated resources, so the action
# config itself re-reads the preflight. If it failed, project_id and local_path point at
# values that cannot exist and the action fails before uploading anything.
# No lifecycle.action_trigger is used, so creating or updating the project never deploys by itself.

locals {
  blocked = "BLOCKED-ZERO-COST-PREFLIGHT-FAILED"
}

action "tencentcloud_makers_deployment" "preview" {
  config {
    zone_id       = var.makers_zone_id
    project_id    = local.gate_ok ? tencentcloud_makers_project.this.project_id : local.blocked
    via_meta      = "Upload"
    env           = "Preview"
    code_provider = "Upload"
    dist_type     = "Zip" # the action zips local_path; "Folder" deployed the zip as one static file (2026-11-28)
    local_path    = local.gate_ok ? local.artifact_path : "/nonexistent/${local.blocked}"
  }
}

action "tencentcloud_makers_deployment" "production" {
  config {
    zone_id       = var.makers_zone_id
    project_id    = local.gate_ok && var.allow_production ? tencentcloud_makers_project.this.project_id : local.blocked
    via_meta      = "Upload"
    env           = "Production"
    code_provider = "Upload"
    dist_type     = "Zip" # the action zips local_path; "Folder" deployed the zip as one static file (2026-11-28)
    local_path    = local.gate_ok && var.allow_production ? local.artifact_path : "/nonexistent/${local.blocked}"
  }
}
