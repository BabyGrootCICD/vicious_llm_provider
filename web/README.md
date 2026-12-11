# Private chat page (Cloudflare Pages + Cloudflare Access)

A small chat UI for the zero-cost gateway with a live meter for every free-tier resource (model tokens, Cloud and
Edge Function executions, KV and Blob storage), the current cycle and the next reset. When the gateway pauses itself,
the page shows why and offers **Check renewal**.

```
browser ──(Cloudflare Access login)──> chat.<your-domain>  (Cloudflare Pages)
                                         ├─ /            static page (web/public)
                                         └─ /api/*       Pages Function (web/lib/proxy.ts)
                                                          ├─ verifies the Access JWT again (signature, AUD, issuer, email)
                                                          ├─ forwards only: chat/completions, models, usage, renewal-check
                                                          └─ adds  Authorization: Bearer <GATEWAY_TOKEN secret>
                                                               ──> https://zero-cost-serverless-llm.edgeone.dev/v1/...
```

- The gateway token is a Pages **secret**. The browser never sees it.
- Chats and settings are kept only in your browser's `localStorage`.
- Everything here stays inside Cloudflare's free plan: Access is free for up to 50 users, and Pages Functions allow
  100k requests a day. Each chat message is 1 Cloud Function execution on Makers, and each meter refresh is 1 more.

## 1. A separate gateway token for the page
Give the page its own token, so you can revoke it without touching your CLI token. `scripts/iac.sh` deploys the
SHA-256 of every `.ignore/*-client-token` file:
```bash
openssl rand -hex 32 > .ignore/web-client-token
CONFIRM_ZERO_COST=yes scripts/deploy.sh production   # the gateway now accepts both tokens
```

## 2. Deploy the page
Requires a Cloudflare account with a domain on Cloudflare (for the custom hostname).
```bash
cd web
npx wrangler login
npx wrangler pages project create zc-chat --production-branch main
npx wrangler pages secret put GATEWAY_TOKEN --project-name zc-chat    # paste .ignore/web-client-token
(cd .. && npm run web:build)                                          # web/src/app.ts + web/public -> web/build
npx wrangler pages deploy                                              # uses wrangler.toml (build/ + functions/)
```
Then go to **Workers & Pages → zc-chat → Custom domains** and add `chat.<your-domain>`.

## 3. Lock it with Cloudflare Access
In **Zero Trust → Access → Applications → Add an application → Self-hosted**:
1. Application domains: `chat.<your-domain>` **and** `zc-chat.pages.dev` **and** `*.zc-chat.pages.dev` (preview
   deployments). If the `pages.dev` names are not covered, they bypass Access.
2. Policy: **Allow**, Include → **Emails** → your email.
3. Login method: one-time PIN to your email works with no extra setup.
4. Save. Then copy the application's **Audience (AUD) tag** (Overview tab) and your team domain
   (**Settings → Custom pages**, `<team>.cloudflareaccess.com`).

Put them in `local.env` at the repo root (gitignored), not in `wrangler.toml`:
```bash
ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com
ACCESS_AUD=<aud tag>            # comma-separate several Access apps
ALLOWED_EMAILS=you@example.com
```
Push them to the Pages project as secrets, then redeploy (from `web/`):
```bash
npm run web:secrets
npx wrangler pages deploy --branch main
```
Until these three values are set, the proxy answers every `/api/*` call with 403 (fail closed).

## 4. Check it
- In a private window, `https://chat.<your-domain>` and `https://zc-chat.pages.dev` should both redirect to the Access login.
- `curl -i https://chat.<your-domain>/api/usage` (no login) should be blocked by Access. A request that somehow skips
  Access still gets 403 from the proxy.
- After you log in: the meters load, and a message streams a reply.

## Local preview (no Cloudflare)
```bash
export MOCK_GATEWAY_TOKEN="$(openssl rand -hex 24)"
npm run dev &                                        # mock gateway, no real inference
GATEWAY_TOKEN=$MOCK_GATEWAY_TOKEN npm run web:dev    # http://127.0.0.1:8788
```
`scripts/web-dev.ts` builds the page and runs the same proxy code. The Access check is skipped only because the host is localhost.
