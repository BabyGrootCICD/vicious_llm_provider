# Design-time zero-cost gate for Conftest (OPA Rego v1 syntax).
#   conftest test config/policy.json edgeone.json config/model-registry.json -p policies/
# Mirrors validatePolicy() in src/policy.js. The JS validator is the runtime source of truth;
# CI runs both so the two cannot drift silently.
package main

import rego.v1

is_policy if input.billing
is_edgeone if input.cloudFunctions
is_edgeone if input.schedules
is_registry if input.models

forbidden_flags := ["paid_resources", "paid_fallback", "auto_upgrade", "auto_renewal", "unknown_billing"]

allowed_resources := {"edge_functions", "cloud_functions", "sandbox", "models", "kv", "blob"}

required_alibaba_forbidden := {
	"gpu", "ecs", "function_compute", "pai", "oss", "fine_tuning",
	"batch_inference", "paid_subscription", "provisioned_throughput", "oauth_free_tier",
}

# ---- config/policy.json ----

deny contains "billing.maximum_usd must be 0" if {
	is_policy
	input.billing.maximum_usd != 0
}

deny contains "billing.maximum_lifetime_usd must be 0" if {
	is_policy
	input.billing.maximum_lifetime_usd != 0
}

deny contains "billing.default_action must be deny" if {
	is_policy
	input.billing.default_action != "deny"
}

deny contains msg if {
	is_policy
	some f in forbidden_flags
	input.billing[f] != "forbidden"
	msg := sprintf("billing.%s must be forbidden", [f])
}

deny contains "billing.budget_safety_ratio must be in (0, 0.8]" if {
	is_policy
	r := input.billing.budget_safety_ratio
	not r > 0
}

deny contains "billing.budget_safety_ratio must be in (0, 0.8]" if {
	is_policy
	input.billing.budget_safety_ratio > 0.8
}

deny contains "infrastructure.required_plan must be free" if {
	is_policy
	input.infrastructure.required_plan != "free"
}

deny contains msg if {
	is_policy
	some k, _ in input.infrastructure.resources
	not k in allowed_resources
	msg := sprintf("unknown infrastructure resource: %s", [k])
}

deny contains "sandbox must stay disabled until the PoC gate passes" if {
	is_policy
	input.infrastructure.resources.sandbox == true
}

deny contains msg if {
	is_policy
	some name, _ in input.providers
	not name in {"tencent", "studio", "modal", "alibaba"}
	msg := sprintf("unknown provider: %s", [name])
}

deny contains "providers.alibaba.auto_enable must be false" if {
	is_policy
	input.providers.alibaba.auto_enable != false
}

deny contains "providers.alibaba.region must be ap-southeast-1" if {
	is_policy
	input.providers.alibaba.region != "ap-southeast-1"
}

deny contains msg if {
	is_policy
	some f in required_alibaba_forbidden
	not f in {x | some x in input.providers.alibaba.forbidden}
	msg := sprintf("providers.alibaba.forbidden must include %s", [f])
}

deny contains msg if {
	is_policy
	some k, v in input.providers.alibaba.requirements
	v != true
	msg := sprintf("providers.alibaba.requirements.%s must be true", [k])
}

deny contains msg if {
	is_policy
	some f in ["fallback_on_refusal", "fallback_on_unknown_billing", "fallback_after_partial_stream"]
	input.routing[f] != false
	msg := sprintf("routing.%s must be false", [f])
}

deny contains "routing.order must start with tencent.models" if {
	is_policy
	not input.routing.order[0] in {"tencent.models", "tencent.studio"}
}

deny contains "routing.order must include tencent.models" if {
	is_policy
	not "tencent.models" in {o | some o in input.routing.order}
}

# Cloud Studio free GPU: never more minutes than the official free 10,000/month.
deny contains "providers.studio.gpu_free_minutes_monthly must be 1..10000" if {
	is_policy
	input.providers.studio
	m := object.get(input.providers.studio, "gpu_free_minutes_monthly", 0)
	not m >= 1
}

deny contains "providers.studio.gpu_free_minutes_monthly must be 1..10000" if {
	is_policy
	input.providers.studio.gpu_free_minutes_monthly > 10000
}

deny contains "providers.studio.role must be self_hosted" if {
	is_policy
	input.providers.studio
	input.providers.studio.role != "self_hosted"
}

# Modal GPU: paid only from the Starter credit (never more than $30/month), one container.
deny contains "providers.modal.monthly_credit_usd must be in (0, 30]" if {
	is_policy
	input.providers.modal
	c := object.get(input.providers.modal, "monthly_credit_usd", 0)
	not c > 0
}

deny contains "providers.modal.monthly_credit_usd must be in (0, 30]" if {
	is_policy
	input.providers.modal.monthly_credit_usd > 30
}

deny contains "providers.modal.role must be self_hosted" if {
	is_policy
	input.providers.modal
	input.providers.modal.role != "self_hosted"
}

deny contains "providers.modal.max_containers must be 1" if {
	is_policy
	input.providers.modal
	object.get(input.providers.modal, "max_containers", 0) != 1
}

deny contains "routing.order must not contain sandbox" if {
	is_policy
	some o in input.routing.order
	contains(o, "sandbox")
}

deny contains "routing.exhaustion must reject with 503" if {
	is_policy
	input.routing.exhaustion.http_status != 503
}

# ---- free tier (mirrors crates/zc-core/src/free_tier.rs) ----
# Official EdgeOne Makers free edition (https://pages.edgeone.ai/document/limits-and-quotas,
# read 2026-12-04). Limits may be lowered in config/policy.json, never raised.
official_free_tier := {
	"model_tokens": {"limit": 500000, "period": "monthly"},
	"edge_executions": {"limit": 3000000, "period": "monthly"},
	"cloud_executions": {"limit": 1000000, "period": "monthly"},
	"kv_bytes": {"limit": 1073741824, "period": "none"},
	"blob_bytes": {"limit": 1073741824, "period": "none"},
}

deny contains "free_tier is required" if {
	is_policy
	not input.free_tier
}

deny contains "free_tier.source must be the official limits page" if {
	is_policy
	input.free_tier.source != "https://pages.edgeone.ai/document/limits-and-quotas"
}

deny contains msg if {
	is_policy
	input.free_tier
	some r, o in official_free_tier
	not input.free_tier.resources[r]
	msg := sprintf("free_tier.resources.%s is required", [r])
}

deny contains msg if {
	is_policy
	some r, v in input.free_tier.resources
	not official_free_tier[r]
	msg := sprintf("unknown free_tier resource: %s", [r])
}

deny contains msg if {
	is_policy
	some r, v in input.free_tier.resources
	o := official_free_tier[r]
	v.limit > o.limit
	msg := sprintf("free_tier.resources.%s.limit must not exceed the official %d", [r, o.limit])
}

deny contains msg if {
	is_policy
	some r, v in input.free_tier.resources
	o := official_free_tier[r]
	v.period != o.period
	msg := sprintf("free_tier.resources.%s.period must be %s", [r, o.period])
}

deny contains "providers.tencent.quota is replaced by free_tier.resources.model_tokens" if {
	is_policy
	input.providers.tencent.quota
}

# ---- edgeone.json ----

deny contains "edgeone.json must not configure agents (separate Agents/Sandbox quota)" if {
	is_edgeone
	input.agents
}

deny contains "cloudFunctions.maxDuration must be <= 120" if {
	is_edgeone
	input.cloudFunctions.maxDuration > 120
}

deny contains "cloudFunctions.nodejs.maxDuration must be <= 120" if {
	is_edgeone
	input.cloudFunctions.nodejs.maxDuration > 120
}

# ---- config/model-registry.json ----

deny contains msg if {
	is_registry
	some m in input.models
	some r in m.routes
	not r.provider in {"tencent", "studio", "modal", "alibaba"}
	msg := sprintf("model %s routes to unknown provider %s", [m.id, r.provider])
}

# ---- capped payment card (Tencent requires a card for write APIs) ----

deny contains "billing.payment_card.allowed must be capped_only" if {
	is_policy
	input.billing.payment_card.allowed != "capped_only"
}

deny contains "billing.payment_card.max_limit_usd must be <= 5" if {
	is_policy
	input.billing.payment_card.max_limit_usd > 5
}

deny contains msg if {
	is_policy
	some t in input.billing.payment_card.allowed_types
	not t in {"virtual", "prepaid"}
	msg := sprintf("billing.payment_card.allowed_types must not include %s", [t])
}

deny contains "billing.cost_guard.max_month_spend_usd must be 0" if {
	is_policy
	input.billing.cost_guard.max_month_spend_usd != 0
}
