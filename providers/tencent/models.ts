// Tencent EdgeOne Makers Models (built-in AI gateway, OpenAI-compatible, native SSE).
// Docs: https://makers.edgeone.link/document/models , https://pages.edgeone.ai/document/agents
// Env: AI_GATEWAY_BASE_URL (default below), AI_GATEWAY_API_KEY.
// Admission (Rust core) additionally requires TENCENT_LIVE=1 plus fresh evidence.
import { classify } from '../../src/core.ts';
import { createOpenAICompatProvider } from '../openai-compatible.ts';
import type { FetchLike, Provider } from '../types.ts';

export const DEFAULT_BASE_URL = 'https://ai-gateway.edgeone.link/v1';

export function createTencentProvider(env: Record<string, string | undefined> = {}, fetchImpl?: FetchLike): Provider {
  const baseUrl = env.AI_GATEWAY_BASE_URL || DEFAULT_BASE_URL;
  if (!/^https:\/\//.test(baseUrl)) throw new Error('AI_GATEWAY_BASE_URL must be https');
  return createOpenAICompatProvider({ name: 'tencent', baseUrl, apiKey: env.AI_GATEWAY_API_KEY, fetchImpl });
}

/** Tencent's gateway error codes are not documented; the Rust classifier is deliberately conservative. */
export const classifyTencent = (status: number, code: string | null = null) => classify('tencent', status, code);
