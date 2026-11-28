// Strict validation of POST /v1/chat/completions bodies. Unknown fields are rejected:
// an allowlist is the only way to make sure no cost-bearing option (n>1, batch, audio...)
// slips through to a provider.

const ALLOWED_FIELDS = new Set([
  'model', 'messages', 'stream', 'stream_options', 'max_tokens', 'max_completion_tokens',
  'temperature', 'top_p', 'stop', 'seed', 'presence_penalty', 'frequency_penalty',
  'tools', 'tool_choice', 'parallel_tool_calls', 'response_format', 'user', 'n', 'metadata', 'store',
  'thinking',
]);
// Client bookkeeping fields some agent SDKs always send; they never reach a provider.
const DROPPED_FIELDS = ['user', 'metadata', 'store'];
const ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool']);

const fail = (message, param = null) => ({ ok: false, status: 400, code: 'invalid_request', message, param });

function validContent(c) {
  if (c === null || typeof c === 'string') return true;
  if (!Array.isArray(c)) return false;
  // Text parts only: image/audio/file parts can be billed differently and are not admitted.
  return c.every((p) => p && p.type === 'text' && typeof p.text === 'string');
}

/**
 * @returns {{ok:true, value:object, needs:string[]}|{ok:false,status:number,code:string,message:string}}
 * `needs` lists the capabilities a route must declare (stream, tools, json).
 */
export function validateChatRequest(body, limits) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('Body must be a JSON object');
  for (const k of Object.keys(body)) if (!ALLOWED_FIELDS.has(k)) return fail(`Unsupported field: ${k}`, k);
  if (typeof body.model !== 'string' || !body.model || body.model.length > 128) return fail('model is required', 'model');
  if (!Array.isArray(body.messages) || body.messages.length === 0) return fail('messages must be a non-empty array', 'messages');
  if (body.messages.length > limits.max_messages) return fail(`messages exceeds ${limits.max_messages}`, 'messages');
  for (const [i, m] of body.messages.entries()) {
    if (!m || typeof m !== 'object' || !ROLES.has(m.role)) return fail(`messages[${i}].role is invalid`, 'messages');
    if (!validContent(m.content)) return fail(`messages[${i}].content must be text`, 'messages');
    if (m.content === null && !(m.role === 'assistant' && Array.isArray(m.tool_calls))) return fail(`messages[${i}].content is required`, 'messages');
  }
  if (body.n !== undefined && body.n !== 1) return fail('Only n=1 is supported', 'n');
  if (body.stream !== undefined && typeof body.stream !== 'boolean') return fail('stream must be boolean', 'stream');

  const maxOut = body.max_completion_tokens ?? body.max_tokens;
  if (maxOut !== undefined && !(Number.isInteger(maxOut) && maxOut > 0)) return fail('max_tokens must be a positive integer', 'max_tokens');
  // Agents routinely ask for 8k-32k output tokens: clamp (cost stays bounded) instead of rejecting.

  if (body.thinking !== undefined && !['enabled', 'disabled'].includes(body.thinking?.type)) return fail('thinking.type must be enabled or disabled', 'thinking');

  const needs = [];
  if (body.stream === true) needs.push('stream');
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || body.tools.length > 32) return fail('tools must be an array of at most 32 functions', 'tools');
    if (!body.tools.every((t) => t?.type === 'function' && typeof t.function?.name === 'string')) return fail('Only function tools are supported', 'tools');
    if (body.tools.length) needs.push('tools');
  }
  if (body.response_format !== undefined) {
    const t = body.response_format?.type;
    if (!['text', 'json_object', 'json_schema'].includes(t)) return fail('response_format.type is invalid', 'response_format');
    if (t !== 'text') needs.push('json');
  }

  // Normalised upstream body: bounded output, usage reporting on streams, no end-user identifier.
  const value = { ...body };
  for (const f of DROPPED_FIELDS) delete value[f];
  delete value.n;
  delete value.max_completion_tokens;
  value.max_tokens = Math.min(maxOut ?? limits.max_output_tokens, limits.max_output_tokens);
  // Reasoning is OFF unless the client asks for it: DeepSeek V4 otherwise spends hidden reasoning
  // tokens (and a larger prompt template) on every call, out of the same 500k free quota.
  if (value.thinking === undefined) value.thinking = { type: limits.default_thinking === 'enabled' ? 'enabled' : 'disabled' };
  if (value.stream) value.stream_options = { include_usage: true };
  else delete value.stream_options;
  return { ok: true, value, needs };
}
