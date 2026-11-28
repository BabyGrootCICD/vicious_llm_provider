# Alibaba Cloud: intentionally no Terraform

Alibaba is an **inference-only** fallback. Nothing is provisioned there, and the parts that need configuring cannot be managed safely as code:

| Need | IaC support (checked 2026-11-28) | Decision |
|---|---|---|
| Model Studio API key restricted to specific models (custom permissions) | `aliyun/alicloud` 2.3.0 has no Model Studio / Bailian resources. ROS `ALIYUN::Bailian::ApiKey` exists, but its `AuthSetModel` only restricts **IP addresses**, not models. It would create a key that can call every model | Console only. An unrestricted key would break the restricted-key requirement |
| Per-model "Free quota only" switch | No API, Terraform resource or ROS type | Console only; recorded as evidence |
| Free-quota balance and expiry | No API | Console only; recorded as evidence |
| Budget alert | No `alicloud` budget resource (only BSS pricing data sources) | Set up in the Billing console if you want one |

The Terraform-managed Tencent stack sets the Alibaba connection values as Makers env vars: `alibaba_base_url` (validated to Singapore only) and `alibaba_api_key`. Follow docs/REGISTRATION.md section B for the console steps.

Teardown: delete the API key in the console. Free quota expires on its own after 90 days.
