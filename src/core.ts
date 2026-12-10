// Typed bridge to the Rust decision core (crates/zc-core), compiled to WebAssembly
// (crates/zc-wasm). Every zero-cost decision — policy validation, admission, request
// validation, budget arithmetic, error classification, token hashing — is made in Rust; this
// file only moves JSON across the boundary.
//
// The wasm bytes are embedded as base64 in src/core.wasm.generated.ts (written by
// `zc embed-wasm`), so the module survives any bundling on the Makers platform.
// If the module cannot be loaded or a call fails, `CoreError` is thrown and the gateway fails
// closed (503 / 500, never "allow").
import WASM_BASE64 from './core.wasm.generated.ts';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type JsonObject = { [k: string]: any };

export class CoreError extends Error {
  override name = 'CoreError';
}

interface Exports {
  memory: WebAssembly.Memory;
  zc_alloc(len: number): number;
  zc_free(ptr: number, len: number): void;
  zc_call(opPtr: number, opLen: number, argsPtr: number, argsLen: number): bigint;
}

let exportsCache: Exports | null = null;
const enc = new TextEncoder();
const dec = new TextDecoder();

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function load(): Exports {
  if (exportsCache) return exportsCache;
  if (typeof WASM_BASE64 !== 'string' || WASM_BASE64.length === 0) throw new CoreError('wasm core not built (run: npm run build:wasm)');
  const module = new WebAssembly.Module(decodeBase64(WASM_BASE64) as BufferSource);
  const instance = new WebAssembly.Instance(module, {});
  exportsCache = instance.exports as unknown as Exports;
  return exportsCache;
}

function put(ex: Exports, s: string): [number, number] {
  const bytes = enc.encode(s);
  const ptr = ex.zc_alloc(bytes.length);
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  return [ptr, bytes.length];
}

/** Low-level call: `op` with JSON-serialisable `args`; returns the op's result or throws. */
export function call<T = any>(op: string, args: JsonObject = {}): T {
  const ex = load();
  const [opPtr, opLen] = put(ex, op);
  const [argPtr, argLen] = put(ex, JSON.stringify(args));
  let packed: bigint;
  try {
    packed = ex.zc_call(opPtr, opLen, argPtr, argLen);
  } finally {
    ex.zc_free(opPtr, opLen);
    ex.zc_free(argPtr, argLen);
  }
  const ptr = Number(packed >> 32n);
  const len = Number(packed & 0xffffffffn);
  const text = dec.decode(new Uint8Array(ex.memory.buffer, ptr, len));
  ex.zc_free(ptr, len);
  const out = JSON.parse(text) as { ok: boolean; result?: T; error?: string };
  if (!out.ok) throw new CoreError(out.error ?? 'core call failed');
  return out.result as T;
}

// ---- typed wrappers -------------------------------------------------------------------

export interface PolicyCheck { ok: boolean; errors: string[] }
export interface Admission { admitted: boolean; reason: string }
export type Validation =
  | { ok: true; value: JsonObject; needs: string[] }
  | { ok: false; status: 400; code: string; message: string; param: string | null };
export interface Failure { kind: 'quota_exhausted' | 'unavailable' | 'billing' | 'auth' | 'client_error'; code: string | null; disable: 'model' | 'provider' | null }
export interface PlannedRoute { provider: string; upstream: string; outcome: string }
export interface DailyReport { policy_ok: boolean; ledger_configured: boolean; admitted_routes: number; denied_routes: number }

/** Only the live flags are passed into the core: provider secrets never cross the boundary. */
export function liveEnv(env: Record<string, unknown> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ['TENCENT_LIVE', 'STUDIO_LIVE', 'MODAL_LIVE', 'ALIBABA_LIVE']) if (typeof env[k] === 'string') out[k] = env[k] as string;
  return out;
}

export const validatePolicy = (policy: unknown): PolicyCheck => call('validate_policy', { policy });
export const admitProvider = (a: { provider: string; model: string; policy: unknown; evidence: unknown; env?: Record<string, unknown>; now: number }): Admission =>
  call('admit_provider', { ...a, env: liveEnv(a.env) });
export const parseEvidence = (raw: unknown): JsonObject | null => (typeof raw === 'string' ? call('parse_evidence', { raw }) : null);
export const validateChatRequest = (body: unknown, limits: unknown): Validation => call('validate_chat_request', { body, limits });
export const estimateTokens = (body: unknown): number => call('estimate_tokens', { body });
export const budgetLimit = (policy: unknown, evidence: unknown, provider: string, model?: string | null): number => call('budget_limit', { policy, evidence, provider, model: model ?? '' });
export const ledgerKey = (policy: unknown, provider: string, model: string | null | undefined, now: number): string => call('ledger_key', { policy, provider, model: model ?? '', now });
export const disableKey = (provider: string, model?: string | null): string => call('disable_key', { provider, model: model ?? null });
export const reserveDecision = (limit: number, key: string, raw: unknown, tokens: number):
  { ok: true; key: string; new_used: number } | { ok: false; reason: 'budget_exhausted' | 'ledger_unavailable' } =>
  call('reserve', { limit, key, raw: raw ?? null, tokens });
export const settleValue = (raw: unknown, reserved: number, actual: number | null): number | null =>
  call('settle', { raw: raw ?? null, reserved, actual: Number.isFinite(actual) ? actual : null });
export const classify = (provider: string, status: number, code: string | null): Failure => call('classify', { provider, status, code });
export const extractErrorCode = (body: unknown): string | null => call('extract_error_code', { body: body ?? null });
export const isAllowedAlibabaBaseUrl = (url: unknown): boolean => call('is_allowed_alibaba_base_url', { url: typeof url === 'string' ? url : null });
export const sha256Hex = (text: string): string => call('sha256_hex', { text });
export const parseTokenHashes = (raw: unknown): string[] => call('parse_token_hashes', { raw: raw == null ? '' : String(raw) });
export const authenticateHeader = (header: string | null, hashes: string[]): string | null => call('authenticate', { header, hashes });
export const planRoutes = (a: { policy: unknown; registry: unknown; evidence: unknown; env: Record<string, unknown>; model: string; needs: string[]; adapters: string[]; now: number }):
  { found: boolean; routes: PlannedRoute[] } => call('plan_routes', { ...a, env: liveEnv(a.env) });
export const servableModels = (a: { policy: unknown; registry: unknown; evidence: unknown; env: Record<string, unknown>; adapters: string[]; now: number }): string[] =>
  call('servable_models', { ...a, env: liveEnv(a.env) });
export const dailyReport = (a: { policy: unknown; registry: unknown; evidence: unknown; env: Record<string, unknown>; ledger_configured: boolean; now: number }): DailyReport =>
  call('daily_report', { ...a, env: liveEnv(a.env) });
export const studioMinuteCap = (policy: unknown): number => call('studio_minute_cap', { policy });
export const coreVersion = (): string => call('version');

// ---- free tier (crates/zc-core/src/free_tier.rs) --------------------------------------
export type FreeTierResource = 'model_tokens' | 'edge_executions' | 'cloud_executions' | 'kv_bytes' | 'blob_bytes';
export interface FreeTierConstants { flag_key: string; legacy_tokens_key: string; legacy_migrated_key: string; resources: FreeTierResource[] }
export interface Renewal { renewed: boolean; paused: boolean; reason: string; cycle_start: string; next_reset: string }
let constantsCache: FreeTierConstants | null = null;
export function freeTierConstants(): FreeTierConstants {
  if (!constantsCache) constantsCache = call<FreeTierConstants>('free_tier_constants');
  return constantsCache;
}
export const freeTierKey = (policy: unknown, resource: FreeTierResource, now: number): string => call('free_tier_key', { policy, resource, now });
export const freeTierCount = (policy: unknown, resource: FreeTierResource, raw: unknown):
  { ok: true; new: number; exhausted: boolean } | { ok: false } => call('free_tier_count', { policy, resource, raw: raw ?? null });
export const freeTierExhausted = (policy: unknown, resource: FreeTierResource, used: number): boolean => call('free_tier_exhausted', { policy, resource, used });
export const freeTierPauseFlag = (policy: unknown, resource: FreeTierResource, now: number): JsonObject => call('free_tier_pause_flag', { policy, resource, now });
export const freeTierRenewal = (policy: unknown, flag: unknown, used: Record<string, unknown>, now: number): Renewal =>
  call('free_tier_renewal', { policy, flag: flag ?? null, used, now });
export const usageReport = (policy: unknown, used: Record<string, unknown>, flag: unknown, now: number): JsonObject =>
  call('usage_report', { policy, used, flag: flag ?? null, now });
