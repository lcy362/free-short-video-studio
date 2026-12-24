// Keep the fast/slow retry cadence. Never shorten a server delay.
// A value beyond our local budget ends the loop.
export function retryAfterMs(response: Response, now = Date.now()): number {
  const value = response.headers?.get?.('Retry-After')?.trim();
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  return Math.max(0, (Date.parse(value) || 0) - now);
}

export function queueDelay(base: number, _streak: number, minimum: number, waited: number, budget: number) {
  // `base` is the interval chosen by fast-retry (2s fast / 30s slow).
  // Do not raise it with exponential backoff: that would break the published
  // 30 probes/min fast-retry cadence. Jitter stays under 1s; Retry-After wins.
  const delay = Math.max(minimum, base) + Math.floor(1000 * Math.random());
  return waited + delay > budget ? null : delay;
}
