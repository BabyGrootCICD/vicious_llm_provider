// Metadata-only structured logging. Prompts, completions, tokens and keys are never logged:
// only the allowlisted fields below are emitted.
const FIELDS = [
  'event', 'request_id', 'caller', 'model', 'provider', 'upstream', 'status', 'code',
  'stream', 'reserved_tokens', 'total_tokens', 'latency_ms', 'attempts', 'reason',
];

export function logEvent(fields, sink = console.log) {
  const out = { ts: new Date().toISOString() };
  for (const k of FIELDS) if (fields[k] !== undefined) out[k] = fields[k];
  try { sink(JSON.stringify(out)); } catch { /* never throw from logging */ }
}
