// Tencent EdgeOne Makers Models (built-in AI gateway, OpenAI-compatible, native SSE).
// Docs: https://makers.edgeone.link/document/models , https://pages.edgeone.ai/document/agents
// Env: AI_GATEWAY_BASE_URL (default below), AI_GATEWAY_API_KEY.
// Admission (src/policy.js) additionally requires TENCENT_LIVE=1 plus fresh evidence.
import { createOpenAICompatProvider } from '../openai-compatible.js';

export const DEFAULT_BASE_URL = 'https://ai-gateway.edgeone.link/v1';

// Tencent's gateway error codes are not documented. Classification is deliberately conservative:
// anything that might be billing-related stops routing instead of falling back.
export function classifyTencent(status, code) {
  if (status === 401) return { kind: 'auth', code, disable: 'provider' };
  if (status === 402 || status === 403) return { kind: 'billing', code, disable: 'provider' };
  if (status === 429) return { kind: 'quota_exhausted', code, disable: null };
  if (status >= 500) return { kind: 'unavailable', code };
  return { kind: 'client_error', code };
}

export function createTencentProvider(env = {}, fetchImpl) {
  const baseUrl = env.AI_GATEWAY_BASE_URL || DEFAULT_BASE_URL;
  if (!/^https:\/\//.test(baseUrl)) throw new Error('AI_GATEWAY_BASE_URL must be https');
  return createOpenAICompatProvider({
    name: 'tencent',
    baseUrl,
    apiKey: env.AI_GATEWAY_API_KEY,
    classify: classifyTencent,
    fetchImpl,
  });
}
