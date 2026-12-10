# Modal GPU: uncensored `gemma-4-31b-heretic` (llama.cpp), capped by the Starter credit

The gateway model `gemma-4-31b-heretic` is served by llama.cpp on a **Modal A10G**, paid only from
the Starter plan's **$30/month free credit**. When Modal is over the cap, cold or unreachable, the
same model id falls back to Makers `deepseek-v4-flash` (the `x-zero-cost-provider` header says which
one answered).

```
client ─► Makers gateway ─(provider "modal")─► api (CPU, FastAPI): bearer auth → credit gate
                                                 │ over cap: 503 modal_budget_exhausted (GPU never starts)
                                                 └─► Llm (A10G, llama-server, max 1 container) ─► SSE back
          └─ fallback ─► @makers/deepseek-v4-flash
```

## Model
`mradermacher/gemma-4-31B-it-heretic-GGUF`, file `gemma-4-31B-it-heretic.Q4_K_M.gguf` (18.7 GB,
Apache-2.0, from `coder3101/gemma-4-31B-it-heretic`, i.e. Google Gemma 4 31B-it decensored with
Heretic). Chosen for its willingness score (10/10 on the UGI leaderboard, Dec 2026), strong
Chinese/English, and fit on one 24 GB GPU. A permissive default system prompt is added when the
caller sends none (`ZC_MODAL_SYSTEM_PROMPT`).

Swap models at deploy time, e.g. `ZC_MODAL_HF_REPO=… ZC_MODAL_HF_FILE=… ZC_MODAL_MODEL_ID=… modal deploy modal_llm/app.py`
(then update `providers.modal.allowed_models` and the registry route).

## The credit cap
| Layer | Value | Where |
|---|---|---|
| Modal workspace budget | ≤ $30 | Dashboard → Settings → Usage & Billing (not settable by CLI/API) |
| Modal spend limit (net charges after credit) | **$0** | same page |
| App meter cap | $30 × 0.8 = **$24** / UTC calendar month | `meter.py`, `config/policy.json` `providers.modal` |
| GPU containers | max 1, scaled to zero after 300 s idle | `app.py` `Llm` |
| Gateway admission | `MODAL_LIVE=1` + fresh `modal` evidence | `crates/zc-core/src/policy.rs` |

The meter takes the **higher** of (a) its own count: every GPU container writes
`(A10G + 2 CPU + 16 GiB RAM) × running seconds + 90 s boot overhead` (≈ $1.21/h) to the
`zc-uncensored-meter` Dict every 30 s, and (b) Modal's `Workspace.billing.summary().metered_cost`
for the whole workspace (cached 5 min). An unreadable meter refuses the request (fail closed).
Budget: about **19–20 GPU-hours a month**. The model is baked into the image (no Volume: Volumes
are billed per GiB-month against the same credit).

## One-time setup
1. Modal account on the **Starter** plan. **Modal refuses every GPU type until a payment method is
   added** (checked 2026-12-10: A10G, L4 and T4 all fail with "Please add a payment method").
   Add only a **capped virtual/prepaid card (limit ≤ $5)**, per `config/policy.json billing.payment_card`.
2. Dashboard → Settings → Usage & Billing: **workspace budget $30 (or less), spend limit $0**.
3. `modal secret create zc-modal MODAL_API_KEY=$(openssl rand -hex 32)` (done; key also in `local.env`).
4. `modal deploy modal_llm/app.py` → note the `api` URL (`https://<workspace>--zc-uncensored-api.modal.run`).
5. Gateway: in `local.env` set `MODAL_BASE_URL=https://<workspace>--zc-uncensored-api.modal.run/v1`;
   add the `modal` block to `config/provider-evidence.json` (see the example file); set
   `modal_live = true` in `infra/terraform/tencent/terraform.tfvars` (CI: secret `MODAL_API_KEY`,
   variables `MODAL_BASE_URL`, `ZC_MODAL_LIVE=true`); deploy as usual.

## API (direct; the gateway exposes the same model at `/v1/chat/completions`)
All routes except `/healthz` need `Authorization: Bearer $MODAL_API_KEY`.
| Route | Notes |
|---|---|
| `GET /healthz` | Liveness, no GPU |
| `GET /v1/models` | `gemma-4-31b-heretic` |
| `POST /v1/chat/completions` | OpenAI-compatible, `stream` supported, `max_tokens` clamped to 2048, 8k context |
| `GET /usage` | `{month, usd_used, usd_own_meter, usd_modal_metered, usd_cap, exhausted, running, …}` |

```bash
URL=https://<workspace>--zc-uncensored-api.modal.run
curl -s $URL/v1/chat/completions -H "authorization: Bearer $MODAL_API_KEY" -H 'content-type: application/json' \
  -d '{"model":"gemma-4-31b-heretic","stream":true,"messages":[{"role":"user","content":"hi"}]}'
curl -s $URL/usage -H "authorization: Bearer $MODAL_API_KEY"
```
The first request after idle waits for a cold start (about 1–2 min to load 18.7 GB onto the GPU).

## Verify once by hand
1. After a test session, `modal billing summary` must be **≤** `usd_used` from `/usage`.
2. Test the gate: `ZC_MODAL_USD_CAP=0.01 modal deploy modal_llm/app.py`, send a chat → expect
   `503 modal_budget_exhausted` and no new GPU container (`modal container list`); redeploy without it.
3. Leave it idle 5 minutes → `modal container list` shows no `Llm` container.

## Turn it off
`modal app stop zc-uncensored` (immediate), and/or `modal_live = false` in Terraform.

## Files
- `app.py`: Modal app (`api` front, `Llm` GPU class, `smoke` local entrypoint: `modal run modal_llm/app.py --prompt …`, which bypasses the gate).
- `meter.py`: pure meter / auth / request helpers. Tests: `python3 -I -m unittest discover -s modal_llm`.

Use it only for authorised red-team targets or an isolated lab, and lawful adult-industry
research; Modal's terms still apply to what the account runs.
