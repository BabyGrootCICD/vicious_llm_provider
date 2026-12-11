variable "region" {
  description = "API region for the tencentcloud provider. Makers itself is global; this only selects the API endpoint."
  type        = string
  default     = "ap-singapore"
}

variable "api_domain" {
  description = "Optional API root domain override for the provider (null = provider default)."
  type        = string
  default     = null
}

variable "makers_zone_id" {
  description = "Makers zone (site) ID, shown in the Makers console after activating the Free plan. Terraform does NOT create zones: creating an EdgeOne zone can purchase a plan."
  type        = string
  validation {
    condition     = can(regex("^zone-[a-z0-9]+$", var.makers_zone_id))
    error_message = "makers_zone_id must look like zone-xxxxxxxx (copy it from the Makers console)."
  }
}

variable "project_name" {
  type    = string
  default = "zero-cost-serverless-llm"
}

variable "area" {
  description = "Acceleration area. `overseas` avoids the mainland ICP-filing requirement."
  type        = string
  default     = "overseas"
  validation {
    condition     = contains(["mainland", "overseas", "global"], var.area)
    error_message = "area must be mainland, overseas or global."
  }
}

variable "node_js_version" {
  # Must match the live project: changing it makes Terraform call ModifyProject, which the
  # Makers API rejects ("Makers project name exists", 2026-12-04) after the env vars were
  # already destroyed for replacement. The project runs 24.18.0 (set on the Tencent side).
  type    = string
  default = "24.18.0"
}

variable "artifact_path" {
  description = "Folder staged by scripts/build-makers.js."
  type        = string
  default     = "../../../build/makers"
}

# ---- runtime switches (both default OFF: fail closed) ----

variable "tencent_live" {
  description = "Sets TENCENT_LIVE=1. Requires providers.tencent.enabled=true in config/policy.json and passing evidence."
  type        = bool
  default     = false
}

variable "alibaba_live" {
  description = "Sets ALIBABA_LIVE=1. Requires providers.alibaba.enabled=true in config/policy.json and passing evidence."
  type        = bool
  default     = false
}

variable "studio_live" {
  description = "Sets STUDIO_LIVE=1: route llama3.2-abliterate to the Cloud Studio free GPU workspace (studio/). Requires providers.studio.enabled=true plus studio_base_url and studio_api_key."
  type        = bool
  default     = false
}

variable "modal_live" {
  description = "Sets MODAL_LIVE=1: route gemma-4-31b-heretic to the Modal GPU app (modal_llm/). Requires providers.modal.enabled=true, modal_base_url, modal_api_key and passing `modal` evidence."
  type        = bool
  default     = false
}

variable "allow_production" {
  description = "Must be true to invoke the Production deployment action. scripts/iac.sh sets it only when CONFIRM_ZERO_COST=yes."
  type        = bool
  default     = false
}

# ---- secrets: pass via TF_VAR_* environment variables, never in terraform.tfvars ----

variable "gateway_token_sha256" {
  description = "Comma-separated SHA-256 hex digests of client bearer tokens."
  type        = string
  sensitive   = true
  validation {
    condition     = can(regex("^[a-f0-9]{64}(,[a-f0-9]{64})*$", var.gateway_token_sha256))
    error_message = "gateway_token_sha256 must be comma-separated lowercase SHA-256 hex digests."
  }
}

variable "ai_gateway_api_key" {
  description = "Makers Models AI gateway key (AI_GATEWAY_API_KEY). Empty = not set."
  type        = string
  sensitive   = true
  default     = ""
}

variable "ai_gateway_base_url" {
  type    = string
  default = "https://ai-gateway.edgeone.link/v1"
  validation {
    condition     = startswith(var.ai_gateway_base_url, "https://")
    error_message = "ai_gateway_base_url must be https."
  }
}

variable "alibaba_base_url" {
  description = "Alibaba Model Studio OpenAI-compatible base URL. Singapore only (the only region with free quota)."
  type        = string
  default     = ""
  validation {
    condition = var.alibaba_base_url == "" || can(regex(
      "^https://([a-z0-9-]+\\.ap-southeast-1\\.maas\\.aliyuncs\\.com|dashscope-intl\\.aliyuncs\\.com)/compatible-mode/v1/?$",
      var.alibaba_base_url,
    ))
    error_message = "alibaba_base_url must be a Singapore (ap-southeast-1) compatible-mode endpoint."
  }
}

variable "alibaba_api_key" {
  description = "Custom-scoped Model Studio API key (created in the console; see docs/REGISTRATION.md). Empty = not set."
  type        = string
  sensitive   = true
  default     = ""
}

variable "studio_base_url" {
  description = "HTTPS URL of the Cloud Studio workspace proxy, ending in /v1 (e.g. https://studio.example.org/v1 via a Cloudflare named tunnel). Empty = not set."
  type        = string
  default     = ""
  validation {
    condition     = var.studio_base_url == "" || can(regex("^https://[^/]+(/.*)?/v1/?$", var.studio_base_url))
    error_message = "studio_base_url must be an https URL ending in /v1."
  }
}

variable "studio_api_key" {
  description = "Bearer key checked by studio/proxy.py (STUDIO_API_KEY in the workspace). Empty = not set."
  type        = string
  sensitive   = true
  default     = ""
}

variable "modal_base_url" {
  description = "URL of the Modal api function, ending in /v1 (https://<workspace>--zc-uncensored-api.modal.run/v1). Empty = not set."
  type        = string
  default     = ""
  validation {
    condition     = var.modal_base_url == "" || can(regex("^https://[^/]+\\.modal\\.run/v1/?$", var.modal_base_url))
    error_message = "modal_base_url must be https://<...>.modal.run/v1."
  }
}

variable "modal_api_key" {
  description = "Bearer key checked by modal_llm/app.py (MODAL_API_KEY in the Modal secret zc-modal). Empty = not set."
  type        = string
  sensitive   = true
  default     = ""
}
