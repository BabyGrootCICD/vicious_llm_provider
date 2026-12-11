# Local Ollama, SearXNG, and document RAG on Mac

Ollama runs natively on macOS and serves both the Llama 3.1 8B chat model and `nomic-embed-text:v1.5`. Docker Desktop runs SearXNG and Open WebUI. Open WebUI uses its embedded Chroma index in the `open-webui` Docker volume, alongside uploaded files and chats. Web Search sends queries to upstream search engines and fetches public pages. Keep the toggle off for private document questions.

## Start

Open Docker Desktop and Ollama, then run these commands from the repository root.

```bash
bash local/setup.sh
docker compose -f local/docker-compose.yml up -d --wait
open http://127.0.0.1:3000
```

Setup reuses `mannix/llama3.1-8b-abliterated:latest` if it is already installed and pulls the 274 MB embedding model if needed. On the first visit, create your local admin account. Select `mannix/llama3.1-8b-abliterated:latest` in the model picker if you have a different model selected.

| Service | Local URL |
|---|---|
| Open WebUI | `http://127.0.0.1:3000` |
| SearXNG | `http://127.0.0.1:8888` |
| Ollama OpenAI-compatible API | `http://127.0.0.1:11434/v1` |

## Verify web search and document retrieval

1. In a new chat, turn on **Web Search** from the `+` menu. Ask `Where does Ollama document its embeddings API?` and check the response's source links. The Compose default uses Open WebUI's Legacy function-calling mode so the app handles retrieval before asking Llama to answer.
2. In **Workspace → Knowledge**, create a knowledge base and upload a text file, Markdown file, or PDF with selectable text. For a quick test, put `The sample lantern inventory code is LANTERN-SAGE-4826.` in `lantern.txt` and upload it. Wait for processing to finish.
3. In a fresh chat with **Web Search** off, attach the knowledge base using `#`, leave its **Full text** switch off, and ask `What is the sample lantern inventory code?` Look for `LANTERN-SAGE-4826` and a citation to `lantern.txt`. Repeat with the knowledge base detached to check whether the answer depends on the source.

Open WebUI's [SearXNG integration](https://docs.openwebui.com/features/chat-conversations/web-search/providers/searxng/) and [Knowledge guide](https://docs.openwebui.com/features/workspace/knowledge/) describe the controls.

## Existing installations

Open WebUI stores admin settings in the Docker volume and gives them priority over Compose defaults. If you started an older version of this stack, check these settings in the admin panel after updating the containers.

| Admin settings | Values |
|---|---|
| Connections | Ollama `http://host.docker.internal:11434`, OpenAI off |
| Models → Model Defaults | Function Calling `Legacy` |
| Web Search | SearXNG, URL `http://searxng:8080/search`, 3 results |
| Documents | Ollama embedding engine, URL `http://host.docker.internal:11434`, model `nomic-embed-text:v1.5` |
| Documents → Advanced embedding settings | Content prefix `search_document: ` and query prefix `search_query: `, each with a trailing space |
| Documents retrieval | Top K `4`, full-text threshold `0` |

Run **Reindex Vectors** if you already indexed documents using a different model or prefix. [Open WebUI environment configuration](https://docs.openwebui.com/reference/env-configuration/)

## Stop or troubleshoot

```bash
docker compose -f local/docker-compose.yml ps
docker compose -f local/docker-compose.yml logs --tail=80 searxng open-webui
curl -fsSG http://127.0.0.1:8888/search --data-urlencode 'q=Ollama documentation' --data-urlencode 'format=json'
docker compose -f local/docker-compose.yml down
```

The `down` command retains the Docker volume. Quit the Ollama macOS app separately if you want to stop model serving.
