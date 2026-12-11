import policyJson from '../config/policy.json' with { type: 'json' };
import { buildDeps } from '../src/runtime.ts';
import { MemoryStore } from '../src/budget.ts';
import { sha256Hex } from '../src/auth.ts';
import { createMockProvider } from '../providers/mock.ts';

export const NOW = Date.parse('2026-11-28T12:00:00Z');
export const TOKEN = 'test-token-0123456789abcdef';
/** Token ledger key of the free-tier cycle containing NOW (cycles start on the 29th, 00:00 UTC). */
export const TOKENS_KEY = 'budget/tencent/model_tokens/2026-10-29';
export const EXEC_KEY = 'budget/tencent/cloud_executions/2026-10-29';
const iso = (ms) => new Date(ms).toISOString();

export function basePolicy() {
  return structuredClone(policyJson);
}

/** Policy with both providers enabled and one allowlisted model each (test-only). */
export function livePolicy() {
  const p = basePolicy();
  p.providers.tencent.enabled = true;
  p.providers.tencent.allowed_models = ['@makers/test-model'];
  p.providers.alibaba.enabled = true;
  p.providers.alibaba.allowed_models = ['qwen-test'];
  return p;
}

export function validEvidence(now = NOW) {
  return {
    schema_version: 1,
    tencent: { plan: 'free', payment_method_bound: false, auto_renew: false, verified_at: iso(now - 86400e3), pricing_verified_at: iso(now - 86400e3), operator: 'tester' },
    alibaba: {
      dedicated_account: true, arrears: false, region: 'ap-southeast-1', verified_at: iso(now - 86400e3), operator: 'tester',
      models: [{
        model: 'qwen-test', region: 'ap-southeast-1', free_quota_only: true,
        free_quota_only_enabled_at: iso(now - 2 * 3600e3), free_tokens: 1_000_000, expires_at: iso(now + 30 * 86400e3),
        key_scope: 'custom', key_models: ['qwen-test'], screenshot_sha256: 'b'.repeat(64), verified_at: iso(now - 86400e3),
      }],
    },
  };
}

export function registry(caps = { chat: true, stream: true, tools: true, json: true }) {
  return {
    models: [{
      id: 'default',
      capabilities: caps,
      routes: [
        { provider: 'tencent', upstream: '@makers/test-model' },
        { provider: 'alibaba', upstream: 'qwen-test' },
      ],
    }],
  };
}

export async function makeDeps({ tencent = null, alibaba = null, policy = livePolicy(), evidence = validEvidence(), store = new MemoryStore(), env = { TENCENT_LIVE: '1', ALIBABA_LIVE: '1' }, reg = registry(), logs = [] } = {}) {
  const providers = {
    tencent: tencent && typeof tencent.chat === 'function' ? tencent : createMockProvider('tencent', tencent),
    alibaba: alibaba && typeof alibaba.chat === 'function' ? alibaba : createMockProvider('alibaba', alibaba),
  };
  return buildDeps(env, {
    policy, registry: reg, evidence, store, providers,
    tokenHashes: [await sha256Hex(TOKEN)],
    logSink: (l) => logs.push(l),
    clock: () => NOW,
  });
}

export function chatRequest(body, { token = TOKEN, method = 'POST' } = {}) {
  return new Request('http://local/v1/chat/completions', {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
}

export const simpleBody = (extra = {}) => ({ model: 'default', messages: [{ role: 'user', content: 'hi' }], ...extra });

export const QUOTA = { ok: false, kind: 'quota_exhausted', status: 429, code: 'q' };
