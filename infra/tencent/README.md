# Tencent EdgeOne Makers deployment contract
- Plan: **Free** only. No payment method, no Pro, no add-ons.
- Deploy: `make deploy-preview` / `CONFIRM_ZERO_COST=yes make deploy-production`. Both run tests, Conftest and `preflight --online` first.
- Config: `edgeone.json` (`cloudFunctions.nodejs.maxDuration: 120`, daily `schedules` self-check). `agents` is forbidden.
- Env vars: see `.env.example`; set them with `edgeone makers env set`.
- Teardown: delete the project in the Makers console (or `edgeone makers` project removal). Blob data goes with it.
See docs/REGISTRATION.md (section A).
