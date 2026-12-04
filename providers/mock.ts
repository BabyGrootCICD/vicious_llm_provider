// Scripted provider for tests and the local mock server. No network.
import type { ChatResult, Provider } from './types.ts';

const enc = new TextEncoder();

export function completion(model: string, content = 'Hello from the mock provider.', { finish_reason = 'stop', total_tokens = 12 } = {}) {
  return {
    id: `chatcmpl-mock-${Math.random().toString(36).slice(2, 10)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason }],
    usage: { prompt_tokens: total_tokens - 4, completion_tokens: 4, total_tokens },
  };
}

/** SSE stream of the given text, split into words. If `failAfter` is set, errors after that many chunks. */
export function sseStream(model: string, text = 'Hello from the mock provider.', { failAfter = null as number | null, total_tokens = 12 } = {}): ReadableStream<Uint8Array> {
  const words = text.split(' ');
  const events = words.map((w, i) => `data: ${JSON.stringify({
    id: 'chatcmpl-mock', object: 'chat.completion.chunk', model,
    choices: [{ index: 0, delta: { content: (i ? ' ' : '') + w }, finish_reason: null }],
  })}\n\n`);
  events.push(`data: ${JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  events.push(`data: ${JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', model, choices: [], usage: { total_tokens } })}\n\n`);
  events.push('data: [DONE]\n\n');
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (failAfter !== null && i >= failAfter) { controller.error(new Error('upstream stream broke')); return; }
      if (i >= events.length) { controller.close(); return; }
      controller.enqueue(enc.encode(events[i++]));
    },
  });
}

export type Script = ChatResult | ((call: { upstream: string; body: any; n: number }) => ChatResult | Promise<ChatResult>) | null;
export type MockProvider = Provider & { calls: { upstream: string; body: any }[] };

/** `script` is a fixed result or a function (call) => result, following the provider contract. */
export function createMockProvider(name: string, script: Script = null): MockProvider {
  const calls: { upstream: string; body: any }[] = [];
  return {
    name,
    configured: true,
    calls,
    async chat({ upstream, body }) {
      calls.push({ upstream, body });
      if (typeof script === 'function') return script({ upstream, body, n: calls.length });
      if (script) return script;
      return body.stream
        ? { ok: true, status: 200, stream: sseStream(upstream) }
        : { ok: true, status: 200, json: completion(upstream) };
    },
  };
}
