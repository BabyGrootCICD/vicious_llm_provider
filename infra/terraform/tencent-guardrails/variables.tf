variable "region" {
  type    = string
  default = "ap-singapore"
}

variable "api_domain" {
  type    = string
  default = null
}

variable "name_prefix" {
  description = "Prefix for CAM users and policies."
  type        = string
  default     = "zc-llm"
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,20}$", var.name_prefix))
    error_message = "name_prefix: lowercase letters, digits and '-', 2-21 chars."
  }
}

variable "enable_billing_alert" {
  description = "Account-wide alert on ANY actual spend >= 0.01 (notification only)."
  type        = bool
  default     = true
}

variable "billing_alert_period_begin" {
  type    = string
  default = "2026-11"
}

variable "billing_alert_period_end" {
  type    = string
  default = "2027-11"
}
