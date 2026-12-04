// Alibaba Cloud Model Studio, OpenAI-compatible mode, Singapore ONLY (the only region with free quota).
// Docs: https://www.alibabacloud.com/help/en/model-studio/new-free-quota
//       https://www.alibabacloud.com/help/en/model-studio/regions
// Env: ALIBABA_BASE_URL (must be a Singapore endpoint), ALIBABA_API_KEY (custom-scoped key).
// Admission (Rust core) additionally requires ALIBABA_LIVE=1 plus fresh per-model evidence.
import { classify, isAllowedAlibabaBaseUrl } from '../../src/core.ts';
import { createOpenAICompatProvider } from '../openai-compatible.ts';
import type { FetchLike, Provider } from '../types.ts';

export { isAllowedAlibabaBaseUrl };
export const FREE_TIER_ONLY_CODE = 'AllocationQuota.FreeTierOnly';

export function createAlibabaProvider(env: Record<string, string | undefined> = {}, fetchImpl?: FetchLike): Provider {
  const baseUrl = env.ALIBABA_BASE_URL;
  const ok = isAllowedAlibabaBaseUrl(baseUrl);
  return createOpenAICompatProvider({
    name: 'alibaba',
    baseUrl: ok ? baseUrl : undefined, // a non-Singapore URL leaves the provider unconfigured
    apiKey: env.ALIBABA_API_KEY,
    fetchImpl,
  });
}

/** FreeTierOnly retires the model; arrears/billing/unexplained 403 stop the provider (Rust classifier). */
export const classifyAlibaba = (status: number, code: string | null = null) => classify('alibaba', status, code);
