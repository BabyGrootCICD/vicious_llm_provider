# Sandbox custom-inference PoC (P2, not routed)

Makers Sandbox is **excluded** from production routing. `infrastructure.resources.sandbox` must be `false`, and `tencent.sandbox` is rejected in `routing.order`. Official docs give 100,000 GB-s/month, 20 concurrent sessions and at most 3600 s per instance on Free. They do **not** document CPU, RAM, disk or network limits, or support for custom weights such as llama.cpp.

Requirements before it can be considered:
1. A separate Makers project. Never the gateway project.
2. Measure real vCPU, RAM, disk, egress and cold start. Record the results here with dates.
3. Use only appropriately licensed small baseline models (for example GGUF under 1 GB). Measure TTFT, tokens/s and peak memory.
4. Confirm that Sandbox GB-s exhaustion pauses the feature rather than billing it (Free plan).
5. Only then propose a policy change to add `tencent.sandbox`, with its own capability flags and budget.
