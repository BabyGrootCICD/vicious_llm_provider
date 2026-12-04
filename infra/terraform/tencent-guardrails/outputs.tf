output "deployer_secret_id" {
  value     = tencentcloud_cam_user.this["deployer"].secret_id
  sensitive = true
}

output "deployer_secret_key" {
  value     = tencentcloud_cam_user.this["deployer"].secret_key
  sensitive = true
}

output "auditor_secret_id" {
  value     = tencentcloud_cam_user.this["auditor"].secret_id
  sensitive = true
}

output "auditor_secret_key" {
  value     = tencentcloud_cam_user.this["auditor"].secret_key
  sensitive = true
}

output "denied_actions" {
  value = local.spend_deny_actions
}
