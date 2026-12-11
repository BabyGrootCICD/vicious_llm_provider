#!/usr/bin/env python3
"""Front door of the Cloud Studio workspace (the only port exposed through the tunnel).

* Bearer auth (STUDIO_API_KEY) on everything except /healthz.
* /v1/* -> Ollama's OpenAI-compatible API on 127.0.0.1:11434, streamed through.
* RAG: when the last user message starts with "/search ", SearXNG (127.0.0.1:8888, JSON) is
  queried first and the top results are added as a numbered source list the model must cite.
* /search?q=... -> the raw SearXNG results (top N).
* Every authenticated request touches ~/.zc-studio/last_activity: watchdog.py stops the
  workspace after ZC_STUDIO_IDLE_MIN minutes without one.
"""
import hmac
import json
import os
import pathlib

from aiohttp import ClientSession, ClientTimeout, web

OLLAMA = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
SEARXNG = os.environ.get("SEARXNG_URL", "http://127.0.0.1:8888")
API_KEY = os.environ.get("STUDIO_API_KEY", "")
TOP_N = int(os.environ.get("ZC_SEARCH_RESULTS", "5"))
ACTIVITY = pathlib.Path(os.path.expanduser(os.environ.get("ZC_STUDIO_DIR", "~/.zc-studio"))) / "last_activity"
PREFIX = "/search "


def search_query(body: dict) -> str | None:
    """The query of a "/search ..." last user message, or None."""
    msgs = body.get("messages")
    if not isinstance(msgs, list) or not msgs:
        return None
    last = msgs[-1]
    if not isinstance(last, dict) or last.get("role") != "user" or not isinstance(last.get("content"), str):
        return None
    text = last["content"]
    if not text.startswith(PREFIX):
        return None
    q = text[len(PREFIX):].strip()
    return q or None


def augment(body: dict, query: str, results: list[dict]) -> dict:
    """Strip the /search prefix and put the sources in a system message just before the question."""
    out = json.loads(json.dumps(body))
    msgs = out["messages"]
    msgs[-1]["content"] = query
    if results:
        lines = [f"[{i}] {r.get('title', '').strip()} - {r.get('url', '')}\n{(r.get('content') or '').strip()[:600]}"
                 for i, r in enumerate(results, 1)]
        note = ("Web search results for the user's question (retrieved just now). Use them, cite them as [n], "
                "and say when they do not answer the question.\n\n" + "\n\n".join(lines))
    else:
        note = "A web search for the user's question returned no results. Say so, then answer from your own knowledge."
    msgs.insert(len(msgs) - 1, {"role": "system", "content": note})
    return out


def authorized(request: web.Request) -> bool:
    got = request.headers.get("authorization", "")
    return bool(API_KEY) and hmac.compare_digest(got.encode(), f"Bearer {API_KEY}".encode())


def touch() -> None:
    try:
        ACTIVITY.parent.mkdir(parents=True, exist_ok=True)
        ACTIVITY.touch()
    except OSError:
        pass


async def searx(session: ClientSession, q: str) -> list[dict]:
    try:
        async with session.get(f"{SEARXNG}/search", params={"q": q, "format": "json"}, timeout=ClientTimeout(total=20)) as r:
            if r.status != 200:
                return []
            data = await r.json(content_type=None)
    except Exception:
        return []
    return [{"title": x.get("title"), "url": x.get("url"), "content": x.get("content")} for x in data.get("results", [])[:TOP_N]]


@web.middleware
async def auth_mw(request: web.Request, handler):
    if request.path == "/healthz":
        return await handler(request)
    if not authorized(request):
        return web.json_response({"error": {"code": "invalid_api_key", "message": "Missing or invalid bearer token."}}, status=401)
    touch()
    return await handler(request)


async def healthz(_: web.Request) -> web.Response:
    return web.json_response({"status": "ok"})


async def search(request: web.Request) -> web.Response:
    q = request.query.get("q", "").strip()
    if not q:
        return web.json_response({"error": {"code": "missing_q"}}, status=400)
    return web.json_response({"query": q, "results": await searx(request.app["session"], q)})


async def v1(request: web.Request) -> web.StreamResponse:
    session: ClientSession = request.app["session"]
    raw = await request.read()
    if request.method == "POST" and request.path == "/v1/chat/completions":
        try:
            body = json.loads(raw)
        except ValueError:
            return web.json_response({"error": {"code": "invalid_json"}}, status=400)
        q = search_query(body)
        if q:
            body = augment(body, q, await searx(session, q))
        raw = json.dumps(body).encode()
    async with session.request(request.method, f"{OLLAMA}{request.path_qs}", data=raw or None,
                               headers={"content-type": "application/json"}, timeout=ClientTimeout(total=None, sock_read=300)) as up:
        resp = web.StreamResponse(status=up.status, headers={"content-type": up.headers.get("content-type", "application/json")})
        await resp.prepare(request)
        async for chunk in up.content.iter_any():
            await resp.write(chunk)
            touch()
        await resp.write_eof()
        return resp


async def on_startup(app: web.Application) -> None:
    app["session"] = ClientSession()


async def on_cleanup(app: web.Application) -> None:
    await app["session"].close()


def make_app() -> web.Application:
    app = web.Application(middlewares=[auth_mw], client_max_size=2 * 1024 * 1024)
    app.router.add_get("/healthz", healthz)
    app.router.add_get("/search", search)
    app.router.add_route("*", "/v1/{tail:.*}", v1)
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    return app


if __name__ == "__main__":
    if not API_KEY:
        raise SystemExit("STUDIO_API_KEY is not set (see studio/env.example)")
    web.run_app(make_app(), host=os.environ.get("ZC_PROXY_HOST", "127.0.0.1"), port=int(os.environ.get("ZC_PROXY_PORT", "8080")))
