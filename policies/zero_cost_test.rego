# opa test policies/
package main_test

import rego.v1

import data.main

good_policy := {
	"billing": {
		"maximum_usd": 0, "maximum_lifetime_usd": 0, "mode": "strict", "default_action": "deny",
		"paid_resources": "forbidden", "paid_fallback": "forbidden", "auto_upgrade": "forbidden",
		"auto_renewal": "forbidden", "unknown_billing": "forbidden", "budget_safety_ratio": 0.8,
		"payment_card": {"allowed": "capped_only", "allowed_types": ["virtual", "prepaid"], "max_limit_usd": 5},
		"cost_guard": {"required_when_card_bound": true, "max_month_spend_usd": 0},
	},
	"infrastructure": {"required_plan": "free", "resources": {"edge_functions": true, "sandbox": false}},
	"free_tier": {
		"source": "https://pages.edgeone.ai/document/limits-and-quotas",
		"resources": {
			"model_tokens": {"limit": 500000, "period": "monthly"},
			"edge_executions": {"limit": 3000000, "period": "monthly"},
			"cloud_executions": {"limit": 1000000, "period": "monthly"},
			"kv_bytes": {"limit": 1073741824, "period": "none"},
			"blob_bytes": {"limit": 1073741824, "period": "none"},
		},
	},
	"providers": {
		"tencent": {},
		"alibaba": {
			"auto_enable": false, "region": "ap-southeast-1", "requirements": {"free_quota_only": true},
			"forbidden": [
				"gpu", "ecs", "function_compute", "pai", "oss", "fine_tuning",
				"batch_inference", "paid_subscription", "provisioned_throughput", "oauth_free_tier",
			],
		},
	},
	"routing": {
		"order": ["tencent.models", "alibaba.model_studio"],
		"fallback_on_refusal": false, "fallback_on_unknown_billing": false, "fallback_after_partial_stream": false,
		"exhaustion": {"http_status": 503},
	},
}

test_good_policy_passes if {
	count(main.deny) == 0 with input as good_policy
}

test_budget_above_zero_denied if {
	"billing.maximum_usd must be 0" in main.deny with input as object.union(good_policy, {"billing": object.union(good_policy.billing, {"maximum_usd": 5})})
}

test_paid_plan_denied if {
	"infrastructure.required_plan must be free" in main.deny with input as object.union(good_policy, {"infrastructure": {"required_plan": "pro", "resources": {}}})
}

test_unknown_resource_denied if {
	"unknown infrastructure resource: gpu" in main.deny with input as object.union(good_policy, {"infrastructure": {"required_plan": "free", "resources": {"gpu": true}}})
}

test_agents_denied if {
	"edgeone.json must not configure agents (separate Agents/Sandbox quota)" in main.deny with input as {"cloudFunctions": {}, "agents": {"framework": "langgraph"}}
}

test_uncapped_card_denied if {
	"billing.payment_card.max_limit_usd must be <= 5" in main.deny with input as object.union(good_policy, {"billing": object.union(good_policy.billing, {"payment_card": {"allowed": "capped_only", "allowed_types": ["virtual"], "max_limit_usd": 500}})})
}

test_credit_card_type_denied if {
	"billing.payment_card.allowed_types must not include credit" in main.deny with input as object.union(good_policy, {"billing": object.union(good_policy.billing, {"payment_card": {"allowed": "capped_only", "allowed_types": ["credit"], "max_limit_usd": 5}})})
}

free_tier_with(r, v) := object.union(good_policy, {"free_tier": object.union(good_policy.free_tier, {"resources": object.union(good_policy.free_tier.resources, {r: v})})})

test_free_tier_limit_above_official_denied if {
	"free_tier.resources.model_tokens.limit must not exceed the official 500000" in main.deny with input as free_tier_with("model_tokens", {"limit": 600000, "period": "monthly"})
}

test_free_tier_period_mismatch_denied if {
	"free_tier.resources.kv_bytes.period must be none" in main.deny with input as free_tier_with("kv_bytes", {"limit": 1, "period": "monthly"})
}

test_free_tier_unknown_resource_denied if {
	"unknown free_tier resource: gpu_seconds" in main.deny with input as free_tier_with("gpu_seconds", {"limit": 1, "period": "none"})
}

test_free_tier_missing_denied if {
	"free_tier is required" in main.deny with input as object.remove(good_policy, ["free_tier"])
}

modal_policy := object.union(good_policy, {"providers": object.union(good_policy.providers, {"modal": {
	"role": "self_hosted", "enabled": true, "monthly_credit_usd": 30, "max_containers": 1,
}})})

test_modal_within_credit_passes if {
	count(main.deny) == 0 with input as modal_policy
}

test_modal_credit_above_starter_denied if {
	p := object.union(modal_policy, {"providers": object.union(modal_policy.providers, {"modal": object.union(modal_policy.providers.modal, {"monthly_credit_usd": 31})})})
	"providers.modal.monthly_credit_usd must be in (0, 30]" in main.deny with input as p
}

test_modal_two_containers_denied if {
	p := object.union(modal_policy, {"providers": object.union(modal_policy.providers, {"modal": object.union(modal_policy.providers.modal, {"max_containers": 2})})})
	"providers.modal.max_containers must be 1" in main.deny with input as p
}
