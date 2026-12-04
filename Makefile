# All cloud changes go through Terraform via scripts/iac.sh, which runs every gate first.
.PHONY: test test-rust test-ts typecheck lint wasm zc policy-test conftest gate preflight build tf-init tf-plan tf-apply deploy-preview deploy-production status destroy dev

ZC := target/release/zc

test: test-rust test-ts

test-rust:
	cargo test --workspace

test-ts: wasm
	node --test "tests/**/*.test.ts"

typecheck:
	npx tsc -p tsconfig.json
	npx tsc -p web/tsconfig.json --noEmit

lint:
	cargo fmt --all --check
	cargo clippy --workspace --all-targets -- -D warnings
	npx tsc -p tsconfig.json
	npx tsc -p web/tsconfig.json --noEmit

zc:
	cargo build --release -p zc-cli

wasm: zc
	$(ZC) build-wasm

policy-test:
	opa test policies/ -v

conftest:
	conftest test config/policy.json edgeone.json config/model-registry.json -p policies/

preflight: zc
	$(ZC) preflight --online

gate:
	scripts/iac.sh gate

build: zc
	$(ZC) build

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
