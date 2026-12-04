# Official references (checked 2026-11-28; empirical findings to 2026-11-29)

| Fact relied on | Source |
|---|---|
| Free plan: "Features pause when quotas are exhausted", "Free forever", no SLA. Pro: quota exhaustion does not suspend features; overage billed hourly | https://pages.edgeone.ai/pricing · https://edgeone.ai/document/226286406910009344 |
| Free quotas (Edge Functions 3M exec/month; Cloud Functions 1M exec/month, 128 MB package, 30–120 s; Sandbox 100k GB-s; Models 500k tokens; KV 1 GB; Blob 1 GB). Enforced "more leniently before the commercial edition officially launches"; quotas "may be adjusted after commercialization" | https://pages.edgeone.ai/document/limits-and-quotas |
| Models: OpenAI-compatible gateway `https://ai-gateway.edgeone.link/v1`, `AI_GATEWAY_API_KEY`, native SSE; token quota is a "limited-time trial quota… shared across all projects" | https://makers.edgeone.link/document/models · https://pages.edgeone.ai/document/agents |
| Edge Functions: 200 ms CPU per execution, 1 MB body, JS only, file routing | https://pages.edgeone.ai/document/edge-functions |
| Cloud Functions: Node 20, 6 MB body; handler `onRequest(context)` with `context.request`/`context.env`; file routing | https://pages.edgeone.ai/document/cloud-functions · https://pages.edgeone.ai/document/node-functions |
| `edgeone.json`: `cloudFunctions.maxDuration` (10–120; the older `cloudFunctions.nodejs.maxDuration` is deprecated per the Makers builder log 2026-11-28); `schedules[{name,cron,path,method,timezone}]` | https://pages.edgeone.ai/document/edgeone-json |
| Blob: `import { getStore } from "@edgeone/pages-blob"`; `get(key,{type,consistency})`, `set(key,value)` | https://edgeone.ai/document/210063146417373184 |
| KV is Edge Functions only and eventually consistent (so the ledger uses Blob) | https://pages.edgeone.ai/document/kv-storage |
| CLI: `edgeone login`, `makers link/dev/deploy/env` | https://pages.edgeone.ai/document/edgeone-cli |
| Alibaba free quota: about 1M tokens per model, 90 days, never reissued, Singapore only, real-time inference only; list of models whose free quota was removed | https://www.alibabacloud.com/help/en/model-studio/new-free-quota |
| Free quota only: per model, off by default, HTTP 403 `AllocationQuota.FreeTierOnly`, needs time to propagate; console-only state (no documented API) | same page · https://www.alibabacloud.com/help/en/model-studio/model-usage-statistics |
| Error codes | https://www.alibabacloud.com/help/en/model-studio/error-code |
| Endpoints per region; workspace domain recommended; DashScope domain gets no new features after 2026-09-30 | https://www.alibabacloud.com/help/en/model-studio/regions |
| API key custom permissions (at most 30 models) | https://www.alibabacloud.com/help/en/model-studio/get-api-key · https://www.alibabacloud.com/help/en/model-studio/permission-management-overview |

## Verified empirically (this account, 2026-11-28/29)
| Finding | How it was found |
|---|---|
| `@makers/deepseek-v4-flash` honors `thinking: {type:"disabled"}`: no `reasoning_content`, 7+1 instead of 33+14 tokens for "Say OK." `reasoning_effort:"low"` and `enable_thinking:false` are ignored | four direct upstream calls (about 250 tokens) |
| Tool calling works on `@makers/deepseek-v4-flash` (`tool_calls` returned) | one upstream call (337 tokens) |
| Makers API (`makers` 2026-11-13) answers only in region `ap-singapore`; others return `UnsupportedRegion` | cost guard |
| Terraform `tencentcloud_makers_deployment` must use `dist_type = "Zip"`; `Folder` deployed the zip as one static file (every route 404) | first deploy |
| The Makers upload build runs **no** `npm install`; dependencies must be vendored into the artifact | deployment log |
| `cloudFunctions.nodejs.maxDuration` is deprecated; use `cloudFunctions.maxDuration` | Makers builder log |
| Edge Functions go live shortly after Cloud Functions on a new deployment | smoke tests |
| CAM service prefix for billing is `finance` (not `billing`); there is no `cbs` service (`cvm:*` covers disks) | `InvalidParameter.ActionServiceNotExist`, validated with temporary policies |
| Makers Cloud Functions run Node.js 20 and accept a WebAssembly module compiled at runtime (`new WebAssembly.Module`), so the Rust core runs there as wasm; Edge Functions are JavaScript-only. There is no Rust runtime | Platform docs (runtimes) plus the `rust-port` preview deploy |
| The Makers function bundler only includes **statically visible** imports: `import(variable)` left `@edgeone/pages-blob` out of the deployment, so the ledger was null and every chat failed closed with 503 `ZERO_COST_BILLING_UNVERIFIED`. The import must be a literal; `zc build` checks this | `rust-port` preview deploy, 2026-11-29 |
| V8's `Date.parse` accepts non-dates such as `"ap-southeast-1"`. The old JS evidence check was fail-open there; the Rust core parses strict ISO-8601 only | Differential test JS vs wasm (2026-11-29) |

## Unverified (treated as unsafe)
- A reported Makers commercialization notice dated Nov 2026 (forum post only; no official source found). Covered by the pricing-drift check.
- Sandbox CPU, RAM, disk and network limits, and whether it can run custom model weights (not documented).
- Tencent AI gateway error codes (not documented). The classifier is conservative.
- Alibaba's OAuth "2,000 calls/day" free tier (FAQ only). Forbidden.
- Whether Alibaba's free-quota-only switch can be turned off before exhaustion (the docs contradict each other).
