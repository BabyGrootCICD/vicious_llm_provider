// Per-instance circuit breaker. Cloud Function instances are ephemeral, so this is
// best-effort protection against hammering an unavailable upstream, not a billing control.
export interface Breaker {
  isOpen(provider: string, now?: number): boolean;
  success(provider: string): void;
  failure(provider: string, now?: number): void;
}

export function createBreaker({ failure_threshold = 3, cooldown_ms = 60000 }: { failure_threshold?: number; cooldown_ms?: number } = {}): Breaker {
  const state = new Map<string, { fails: number; openUntil: number }>();
  return {
    isOpen(provider, now = Date.now()) {
      const s = state.get(provider);
      return !!s && s.openUntil > now;
    },
    success(provider) { state.delete(provider); },
    failure(provider, now = Date.now()) {
      const s = state.get(provider) ?? { fails: 0, openUntil: 0 };
      s.fails += 1;
      if (s.fails >= failure_threshold) {
        s.openUntil = now + cooldown_ms;
        s.fails = 0;
      }
      state.set(provider, s);
    },
  };
}
