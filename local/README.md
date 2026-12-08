# Local version (Mac, Apple Silicon)

The same uncensored model as the cloud, running on your Mac, with SearXNG web search and Open WebUI.
Nothing here costs money or touches Tencent.

```bash
bash local/setup.sh                 # Ollama + huihui_ai/llama3.2-abliterate:3b (2.2 GB)
bash local/setup.sh --with-dolphin  # optional: dolphin3 (Llama 3.1 8B, 4.9 GB; fine on 16 GB RAM)
docker compose -f local/docker-compose.yml up -d
open http://localhost:3000          # Open WebUI; toggle web search in the chat box
```

| Service | URL (127.0.0.1 only) |
|---|---|
| Ollama (native, Metal) | `http://127.0.0.1:11434/v1` (OpenAI-compatible) |
| SearXNG | `http://127.0.0.1:8888` |
| Open WebUI | `http://127.0.0.1:3000` |

Other tools (opencode, aider, SDKs) can use Ollama directly: base URL `http://127.0.0.1:11434/v1`,
any API key, model `huihui_ai/llama3.2-abliterate:3b`.

With ≤16 GB unified memory, keep to 3B–8B models at Q4. 70B abliterated models need ~40 GB.
Stop: `docker compose -f local/docker-compose.yml down` and `brew services stop ollama`.
