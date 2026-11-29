// Provider contract. Every call resolves to one of:
//   { ok: true, status, json }                    non-streaming success
//   { ok: true, status, stream }                  streaming success (raw SSE bytes)
//   { ok: false, kind, status, code, disable? }   classified failure (classification: Rust core)
import type { Failure } from '../src/core.ts';

export type ChatResult =
  | { ok: true; status: number; json: any; stream?: undefined }
  | { ok: true; status: number; stream: ReadableStream<Uint8Array>; json?: undefined }
  | ({ ok: false; status: number; kind: Failure['kind']; code?: string | null; disable?: Failure['disable'] });

export interface Provider {
  name: string;
  configured: boolean;
  chat(call: { upstream: string; body: Record<string, any>; signal?: AbortSignal | null }): Promise<ChatResult>;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
