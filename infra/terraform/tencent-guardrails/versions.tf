terraform {
  required_version = ">= 1.16.0"
  required_providers {
    tencentcloud = {
      source  = "tencentcloudstack/tencentcloud"
      version = "~> 1.83.46"
    }
  }
  # Local, git-ignored state: it contains the deployer/auditor API secrets.
  backend "local" {
    path = "terraform.tfstate"
  }
}

# Bootstrap stack: run ONCE with the root account key (scripts/iac.sh guardrails-apply).
# After it succeeds, nothing else in this repo uses the root key.
provider "tencentcloud" {
  region = var.region
  domain = var.api_domain
}
