terraform {
  # Terraform 1.16+ is required for `action` blocks (tencentcloud_makers_deployment).
  required_version = ">= 1.16.0"

  required_providers {
    tencentcloud = {
      source  = "tencentcloudstack/tencentcloud"
      version = "~> 1.83.46" # first line with makers_project / makers_project_envs / makers_deployment
    }
    external = {
      source  = "hashicorp/external"
      version = "~> 2.3"
    }
  }

  # Local state on purpose: it contains the (sensitive) Makers env var values.
  # The file is git-ignored; keep it on an encrypted disk with mode 0600.
  backend "local" {
    path = "terraform.tfstate"
  }
}

# Credentials come from TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY (a least-privilege CAM
# sub-user, see README.md). Never put keys in .tf or .tfvars files.
provider "tencentcloud" {
  region = var.region
  domain = var.api_domain
}
