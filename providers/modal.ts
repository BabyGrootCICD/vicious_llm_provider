// llama.cpp on a Modal GPU (modal_llm/app.py), OpenAI-compatible, bearer auth.
// Env: MODAL_BASE_URL (https://<workspace>--zc-uncensored-api.modal.run/v1), MODAL_API_KEY.
// Admission also needs MODAL_LIVE=1 and fresh `modal` evidence (capped card, $0 spend limit).
// Over the monthly credit cap the app answers 503 modal_budget_exhausted (Rust core:
// quota_exhausted → next route); a cold start or an outage is `unavailable` → fallback.
import { createOpenAICompatProvider } from './openai-compatible.ts';
import type { FetchLike, Provider } from './types.ts';

/** A cold start loads an 18.7 GB model onto the GPU (about 1-2 min) before the first token. */
export const MODAL_TIMEOUT_MS = 180_000;

export function createModalProvider(env: Record<string, string | undefined> = {}, fetchImpl?: FetchLike): Provider {
  const baseUrl = env.MODAL_BASE_URL || undefined;
  if (baseUrl && !/^https:\/\/[^/]+\.modal\.run(\/.*)?\/v1\/?$/.test(baseUrl)) {
    throw new Error('MODAL_BASE_URL must be https://….modal.run/v1');
  }
  return createOpenAICompatProvider({ name: 'modal', baseUrl, apiKey: env.MODAL_API_KEY, fetchImpl, timeoutMs: MODAL_TIMEOUT_MS });
}
