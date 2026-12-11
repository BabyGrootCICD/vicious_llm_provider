# Sandbox custom-inference PoC (P2, not routed)

Makers Sandbox is **excluded** from production routing. `infrastructure.resources.sandbox` must be `false`, and `tencent.sandbox` is rejected in `routing.order`. Official docs give 100,000 GB-s/month, 20 concurrent sessions and at most 3600 s per instance on Free. They do **not** document CPU, RAM, disk or network limits, or support for custom weights such as llama.cpp.

Requirements before it can be considered:
1. A separate Makers project. Never the gateway project.
2. Measure real vCPU, RAM, disk, egress and cold start. Record the results here with dates.
3. Use only appropriately licensed small baseline models (for example GGUF under 1 GB). Measure TTFT, tokens/s and peak memory.
4. Confirm that Sandbox GB-s exhaustion pauses the feature rather than billing it (Free plan).
5. Only then propose a policy change to add `tencent.sandbox`, with its own capability flags and budget.

## PoC: abliterated 1B on the Free-plan Sandbox (`sandbox/poc/`, 2026-12-09)

Why: the Cloud Studio free GPU needs mainland real-name verification, and the International site
has no free GPU. The Makers Sandbox is on the International Free plan, where an exhausted quota
**suspends the feature and incurs no fees** ([billing-free-plan](https://pages.edgeone.ai/document/billing-free-plan),
[plan comparison](https://pages.edgeone.ai/document/billing-plan-comparison)).

Free budget (per month): 18,000 vCPU-s, 100,000 GB-s memory time, 20 concurrent instances,
1 h max per instance. One instance per `Makers-Conversation-Id`; persist/restore is capped at 25 MiB,
so the 955 MB model is downloaded again on every cold instance.

What it does: `agents/llm` (POST `/llm`, bearer `SANDBOX_API_KEY`) downloads a pinned llama.cpp
CPU build (`b13098`) and `huihui_ai/llama3.2-abliterate:1b` (Q4_K_M GGUF from the Ollama registry),
both sha256-checked, starts `llama-server` on localhost, and answers OpenAI-style. `/llm/stop`
kills the instance to save memory time.

Local check (Ubuntu 24.04 container, arm64, 8 cores): downloads OK, model load 10 s, 7.4 tok/s.

Deploy (separate project, never the gateway project):
```bash
edgeone login                                  # browser sign-in to the International account
cd sandbox/poc && edgeone makers deploy -n zc-sandbox-poc -e production
edgeone makers env set SANDBOX_API_KEY "$(openssl rand -hex 32)"   # then redeploy
SANDBOX_URL=https://<project-domain> SANDBOX_API_KEY=... bash measure.sh
```

| Measured on Makers Sandbox | Value |
|---|---|
| arch / vCPU / memory / /tmp | _pending_ |
| cold start (llama.cpp + model download + load) | _pending_ |
| tokens/s, warm | _pending_ |
| vCPU-s and GB-s per cold start / per 128-token reply | _pending_ |
