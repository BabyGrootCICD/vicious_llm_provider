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
