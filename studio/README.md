# Cloud Studio free GPU (self-hosted `huihui_ai/llama3.2-abliterate:3b`)

The gateway's model `llama3.2-abliterate` is served by Ollama in a Tencent **Cloud Studio free
high-performance workspace** (T4 16 GB). While that workspace is stopped, the same model id falls
back to Makers `deepseek-v4-flash` (the chat page shows which one answered).

```
chat page ──► Pages proxy ──► Makers gateway ──► https://<tunnel>/v1 ──► proxy.py ──► Ollama (GPU)
                                   │  (stopped: 502/530 → fallback)          └─► SearXNG (RAG, "/search …")
                                   └─► @makers/deepseek-v4-flash
watchdog.py ──(minutes, every 60 s)──► gateway /v1/studio/usage ──► chat page status
```

## The quota rules, and why the watchdog exists

Official ([Cloud Studio intro](https://cloud.tencent.com/document/api/1039/80553), read 2026-12-08):
**10,000 high-performance minutes a month are free; beyond that Tencent bills pay-as-you-go**, and
**the free high-performance workspace cannot be driven by the API**. So nothing outside the
workspace can see or stop it. `watchdog.py`, started first by `start.sh`, does it from inside:

| Rule | Value | Where |
|---|---|---|
| Monthly cap | 8,000 min (80% of 10,000) | `config/policy.json` `providers.studio`, `ZC_STUDIO_MINUTE_CAP` |
| Idle stop | 10 min without a request | `idle_stop_minutes`, `ZC_STUDIO_IDLE_MIN` |
| Boot overhead | +3 min counted per start (time before the watchdog runs) | `ZC_STUDIO_BOOT_OVERHEAD_MIN` |
| Month | calendar month, Beijing time | `watchdog.py`, `src/studio.ts` |

The count is kept on the workspace disk **and** in the gateway ledger; each side adopts the higher
value, so a rebuilt workspace continues from the real total. At the cap the watchdog shuts down at
boot, so the GPU stays unused until the next month.

### Verify once by hand (not checkable from code)
1. **Does `shutdown -h now` inside the workspace stop the Cloud Studio minute meter?** Start the
   workspace, note the remaining minutes in the console, set `ZC_STUDIO_IDLE_MIN=1`, wait, and check
   that the console shows the workspace stopped and the minutes stop dropping. If it does not,
   stop it from the console after each use: the watchdog then only kills Ollama and logs a warning.
2. **When does the monthly quota reset** (calendar month in Beijing time is assumed)? If the
   console says otherwise, adjust `month_of` in `watchdog.py` and `studioMonth` in `src/studio.ts`.
3. Compare the console's used minutes with the chat page's count every few days; the page count
   must be **≥** the console's.

## One-time setup
1. In Cloud Studio create a **free high-performance (GPU)** workspace, and clone this repo into it.
2. Cloudflare Zero Trust → Networks → Tunnels: create a tunnel, add the public hostname
   (e.g. `studio.<your-domain>`) → service `http://127.0.0.1:8080`. Copy the tunnel token.
3. In the workspace: `mkdir -p ~/.zc-studio && cp studio/env.example ~/.zc-studio/env && chmod 600 ~/.zc-studio/env`,
   then fill in `STUDIO_API_KEY` (`openssl rand -hex 32`), `ZC_GATEWAY_TOKEN` and `CLOUDFLARE_TUNNEL_TOKEN`.
4. Set `start.sh` as the workspace's start command if the console offers one; otherwise run
   `bash studio/start.sh` each time you start it.
5. On your Mac, in `local.env`: `STUDIO_BASE_URL=https://studio.<your-domain>/v1` and the same
   `STUDIO_API_KEY`; set `studio_live = true` in `infra/terraform/tencent/terraform.tfvars`
   (CI: secret `STUDIO_API_KEY`, variables `STUDIO_BASE_URL`, `ZC_STUDIO_LIVE=true`); then deploy
   as usual (`scripts/iac.sh deploy-preview`).
6. In the chat page's Settings, paste your workspace's Cloud Studio link so **Start GPU ↗** opens it directly.

## Daily use
1. Chat page → **Start GPU ↗** → start the workspace in Cloud Studio (→ run `bash studio/start.sh` if not automatic).
2. Within a minute the page shows **running**; replies say *via Cloud Studio GPU*. Tick **Web search**
   to search with SearXNG first (sources cited as [n]).
3. Walk away: 10 idle minutes later the workspace shuts itself down and replies come from DeepSeek again.

## Rebuilding the workspace (reclaimed after ~30 idle days, or broken)
Create a new free GPU workspace **in the same account**, clone the repo, copy `~/.zc-studio/env`
back (keep it in your password manager), run `bash studio/start.sh`. The tunnel hostname and key
are unchanged, so the gateway and chat page need nothing; the watchdog takes the month's minutes
from the gateway ledger. Do not open extra accounts to get more free minutes: that breaks
Tencent's terms and gets accounts banned.

## Files
- `start.sh`: starts watchdog → Ollama + model → SearXNG → proxy → tunnel (idempotent).
- `watchdog.py`: minutes, idle stop, cap (stdlib only).
- `proxy.py`: bearer auth, `/v1/*` → Ollama, `/search` RAG (aiohttp).
- `searxng-settings.yml`, `env.example`, `test_studio.py` (`python3 -I -m unittest discover -s studio`).

Tencent's terms forbid using its compute for unauthorised scanning/attacks or illegal content, and
accounts that trip its risk controls are banned without appeal. Red-team work belongs only on
targets you are authorised to test or in an isolated lab.
