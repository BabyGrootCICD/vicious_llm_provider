// Alibaba Cloud Model Studio, OpenAI-compatible mode, Singapore ONLY (the only region with free quota).
// Docs: https://www.alibabacloud.com/help/en/model-studio/new-free-quota
//       https://www.alibabacloud.com/help/en/model-studio/regions
// Env: ALIBABA_BASE_URL (must be a Singapore endpoint), ALIBABA_API_KEY (custom-scoped key).
// Admission (src/policy.js) additionally requires ALIBABA_LIVE=1 plus fresh per-model evidence.
import { createOpenAICompatProvider } from '../openai-compatible.js';

// Workspace domain is recommended; the dashscope-intl domain stops receiving new features after 2026-09-30.
const ALLOWED_BASE_URL = [
  /^https:\/\/[a-z0-9-]+\.ap-southeast-1\.maas\.aliyuncs\.com\/compatible-mode\/v1\/?$/,
  /^https:\/\/dashscope-intl\.aliyuncs\.com\/compatible-mode\/v1\/?$/,
];

export function isAllowedAlibabaBaseUrl(url) {
  return typeof url === 'string' && ALLOWED_BASE_URL.some((r) => r.test(url));
}

export const FREE_TIER_ONLY_CODE = 'AllocationQuota.FreeTierOnly';

export function classifyAlibaba(status, code) {
  const c = code ?? '';
  // Free quota exhausted with "Free quota only" enabled: documented HTTP 403. Retire that model permanently.
  if (c === FREE_TIER_ONLY_CODE) return { kind: 'quota_exhausted', code: c, disable: 'model' };
  // Any arrears/billing signal: the whole account is suspect. Stop and do not fall back.
  if (status === 402 || /arrear|overdue|billing|payment|balance/i.test(c)) return { kind: 'billing', code: c, disable: 'provider' };
  if (status === 401 || /InvalidApiKey/i.test(c)) return { kind: 'auth', code: c, disable: 'provider' };
  // Other 403s (e.g. key scope / access denied) are unexplained: treat as unknown billing state.
  if (status === 403) return { kind: 'billing', code: c, disable: 'provider' };
  if (status === 429) return { kind: 'unavailable', code: c };
  if (status >= 500) return { kind: 'unavailable', code: c };
  return { kind: 'client_error', code: c };
}

export function createAlibabaProvider(env = {}, fetchImpl) {
  const baseUrl = env.ALIBABA_BASE_URL;
  const ok = isAllowedAlibabaBaseUrl(baseUrl);
  return createOpenAICompatProvider({
    name: 'alibaba',
    baseUrl: ok ? baseUrl : undefined, // a non-Singapore URL leaves the provider unconfigured
    apiKey: env.ALIBABA_API_KEY,
    classify: classifyAlibaba,
    fetchImpl,
  });
}
