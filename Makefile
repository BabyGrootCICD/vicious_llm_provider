# Deployment is gated: preflight (evidence + live pricing check) and Conftest must pass first.
.PHONY: test preflight policy-test conftest dev deploy-preview deploy-production deploy

test:
	npm test

preflight:
	node scripts/preflight.js --online

policy-test:
	@command -v opa >/dev/null || { echo "opa not installed (brew install opa)"; exit 1; }
	opa test policies/ -v

conftest:
	@command -v conftest >/dev/null || { echo "conftest not installed (brew install conftest): gate FAILS closed"; exit 1; }
	conftest test config/policy.json edgeone.json config/model-registry.json -p policies/

dev:
	npm run dev

# Never deploys without every gate. The Blob ledger SDK is installed only here.
deploy-preview: test conftest preflight
	@command -v edgeone >/dev/null || { echo "EdgeOne CLI missing: npm i -g edgeone"; exit 1; }
	npm install --no-save @edgeone/pages-blob
	edgeone makers deploy -e preview

deploy-production: test conftest preflight
	@test "$(CONFIRM_ZERO_COST)" = "yes" || { echo "Set CONFIRM_ZERO_COST=yes after completing docs/RELEASE_GATES.md"; exit 1; }
	@command -v edgeone >/dev/null || { echo "EdgeOne CLI missing: npm i -g edgeone"; exit 1; }
	npm install --no-save @edgeone/pages-blob
	edgeone makers deploy -e production

deploy: deploy-preview
