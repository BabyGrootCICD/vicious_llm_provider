# CLI-side failover proxy

`clients/failover-proxy.js` runs on your machine. Point your agent CLI at `http://127.0.0.1:8788/v1`.

- It forwards to the deployed gateway (`GATEWAY_URL`) first.
- It falls back **only** when the gateway is unreachable (network error, timeout, 502 or 504). It never falls back on 401/4xx, 503 exhaustion, 503 billing-unverified, or after stream bytes were sent.
- The fallback is Alibaba Model Studio called directly. It uses the same `admitProvider` evidence checks, the 80% budget cap and the fail-closed rules as the gateway. Its ledger is a local file (`~/.zero-cost-llm/ledger.json`). Tencent Makers Models is not reachable from here.

```bash
export GATEWAY_URL=https://<your-project-domain> GATEWAY_TOKEN=<gateway client token>
export LOCAL_PROXY_TOKEN="$(openssl rand -hex 24)"     # what your CLI sends as its API key
export ALIBABA_LIVE=1 ALIBABA_BASE_URL=... ALIBABA_API_KEY=... PROVIDER_EVIDENCE_PATH=config/provider-evidence.json
npm run proxy
```

The local ledger and the gateway's Blob ledger are separate, and both draw on the same Alibaba free quota. The per-model Free Quota Only switch is the hard backstop. Keep the proxy disabled (`ALIBABA_LIVE` unset) unless you need it.
