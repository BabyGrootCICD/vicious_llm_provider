output "project_id" {
  value = tencentcloud_makers_project.this.project_id
}

output "preset_domain" {
  description = "Default project domain. Gateway base URL = https://<preset_domain>/v1"
  value       = tencentcloud_makers_project.this.preset_domain
}

output "project_status" {
  value = tencentcloud_makers_project.this.status
}

output "live_flags" {
  value = { TENCENT_LIVE = var.tencent_live, ALIBABA_LIVE = var.alibaba_live }
}

output "deployments" {
  description = "Most recent deployments (newest first)."
  value = [
    for d in slice(
      data.tencentcloud_makers_deployments.recent.deployments, 0,
      min(10, length(data.tencentcloud_makers_deployments.recent.deployments))
      ) : {
      id           = d.deployment_id
      env          = d.env
      status       = d.status
      used_in_prod = d.used_in_prod
      preview_url  = d.preview_url
      created_on   = d.created_on
    }
  ]
}
