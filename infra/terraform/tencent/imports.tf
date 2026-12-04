# CI runs keep no Terraform state (state would contain the Makers Models key).
# Instead, each run adopts the existing project by id. Locally existing_project_id stays ""
# and these blocks do nothing (Terraform >= 1.7 for_each on import).
variable "existing_project_id" {
  description = "Adopt this existing Makers project (CI only). Empty = create/manage via local state."
  type        = string
  default     = ""
  validation {
    condition     = var.existing_project_id == "" || can(regex("^makers-[a-z0-9]+$", var.existing_project_id))
    error_message = "existing_project_id must look like makers-xxxx."
  }
}

import {
  for_each = var.existing_project_id == "" ? toset([]) : toset([var.existing_project_id])
  to       = tencentcloud_makers_project.this
  id       = "${var.makers_zone_id}#${each.value}"
}

import {
  for_each = var.existing_project_id == "" ? toset([]) : toset([var.existing_project_id])
  to       = tencentcloud_makers_project_envs.this
  id       = "${var.makers_zone_id}#${each.value}"
}
