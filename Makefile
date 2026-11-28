# All cloud changes go through Terraform via scripts/iac.sh, which runs every gate first.
.PHONY: test policy-test conftest gate preflight build tf-init tf-plan tf-apply deploy-preview deploy-production status destroy dev

test:
	npm test

policy-test:
	opa test policies/ -v

conftest:
	conftest test config/policy.json edgeone.json config/model-registry.json -p policies/

preflight:
	node scripts/preflight.js --online

gate:
	scripts/iac.sh gate

build:
	node scripts/build-makers.js

tf-init:
	scripts/iac.sh init

tf-plan:
	scripts/iac.sh plan

tf-apply:
	scripts/iac.sh apply

deploy-preview:
	scripts/iac.sh deploy-preview

deploy-production:
	scripts/iac.sh deploy-production

status:
	scripts/iac.sh status

destroy:
	scripts/iac.sh destroy

dev:
	npm run dev
