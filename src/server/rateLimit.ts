/**
 * Process-wide rate limit for opening new sessions.
 *
 * A token bucket: it holds up to `limit` tokens and refills continuously at
 * `limit / 60` per second, so a burst of `limit` is allowed and the sustained
 * rate is `limit` per minute. The count is per process; with several replicas
 * the cluster-wide ceiling is the replica count times the limit.
 */

export const SESSION_RATE_LIMIT_ENV = 'GALIOT_SESSION_RATE_LIMIT';
export const DEFAULT_SESSION_RATE_LIMIT = 50;

export type RateLimitResult = { ok: true } | { ok: false; retryAfterSeconds: number };

export class SessionRateLimiter {
  private tokens: number;
  private updatedAt: number;

  constructor(
    private readonly limitPerMinute: number,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isInteger(limitPerMinute) || limitPerMinute < 1) {
      throw new RangeError('The session rate limit must be a positive whole number.');
    }
    this.tokens = limitPerMinute;
    this.updatedAt = now();
  }

  take(): RateLimitResult {
    const now = this.now();
    const elapsedSeconds = Math.max(0, now - this.updatedAt) / 1000;
    this.updatedAt = now;
    this.tokens = Math.min(this.limitPerMinute, this.tokens + elapsedSeconds * (this.limitPerMinute / 60));
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { ok: true };
    }
    const secondsPerToken = 60 / this.limitPerMinute;
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - this.tokens) * secondsPerToken)) };
  }
}

/**
 * Sessions per minute from the environment. Unset or empty keeps the default,
 * 0 turns the limit off, and anything but a non-negative whole number refuses
 * to start.
 */
export function sessionRateLimitFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[SESSION_RATE_LIMIT_ENV]?.trim();
  if (raw === undefined || raw === '') return DEFAULT_SESSION_RATE_LIMIT;
  if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error(`${SESSION_RATE_LIMIT_ENV} must be a non-negative whole number of new sessions per minute (0 turns the limit off).`);
  }
  return Number(raw);
}
