// Self-hosted Ollama on the Tencent Cloud Studio free GPU workspace (OpenAI-compatible /v1),
// reached through studio/proxy.py (bearer auth) behind an HTTPS tunnel or port preview URL.
// Env: STUDIO_BASE_URL (https://…/v1), STUDIO_API_KEY. Admission also needs STUDIO_LIVE=1.
// A stopped workspace answers 502/530 (or nothing): the Rust classifier maps that to
// `unavailable`, so the router falls back to Makers deepseek-v4-flash.
import { createOpenAICompatProvider } from '../openai-compatible.ts';
import type { FetchLike, Provider } from '../types.ts';

/** Short timeout: a sleeping workspace must not hold the request before the fallback. */
export const STUDIO_TIMEOUT_MS = 90_000;

export function createStudioProvider(env: Record<string, string | undefined> = {}, fetchImpl?: FetchLike): Provider {
  const baseUrl = env.STUDIO_BASE_URL || undefined;
  if (baseUrl && !/^https:\/\//.test(baseUrl)) throw new Error('STUDIO_BASE_URL must be https');
  return createOpenAICompatProvider({ name: 'studio', baseUrl, apiKey: env.STUDIO_API_KEY, fetchImpl, timeoutMs: STUDIO_TIMEOUT_MS });
}
