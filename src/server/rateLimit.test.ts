import { expect, test } from 'bun:test';
import { SessionRateLimiter, sessionRateLimitFromEnv } from './rateLimit';

test('a burst up to the limit is allowed and the next take is refused with a retry delay', () => {
  const limiter = new SessionRateLimiter(3, () => 0);
  for (let index = 0; index < 3; index++) expect(limiter.take()).toEqual({ ok: true });
  const refused = limiter.take();
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.retryAfterSeconds).toBeGreaterThan(0);
});

test('tokens refill continuously and never exceed the limit', () => {
  let now = 0;
  const limiter = new SessionRateLimiter(60, () => now);
  for (let index = 0; index < 60; index++) limiter.take();
  expect(limiter.take().ok).toBe(false);
  now += 1000; // 60 per minute is one token per second
  expect(limiter.take().ok).toBe(true);
  expect(limiter.take().ok).toBe(false);
  now += 10 * 60 * 1000;
  for (let index = 0; index < 60; index++) expect(limiter.take().ok).toBe(true);
  expect(limiter.take().ok).toBe(false);
});

test('the retry delay tracks the refill rate', () => {
  const limiter = new SessionRateLimiter(2, () => 0);
  limiter.take();
  limiter.take();
  expect(limiter.take()).toEqual({ ok: false, retryAfterSeconds: 30 });
});

test('a limiter is never built for zero or a malformed limit', () => {
  for (const limit of [0, -1, 1.5, Number.NaN]) expect(() => new SessionRateLimiter(limit)).toThrow(RangeError);
});

test('the environment value defaults to 50, allows 0 to disable, and rejects anything else', () => {
  expect(sessionRateLimitFromEnv({})).toBe(50);
  expect(sessionRateLimitFromEnv({ GALIOT_SESSION_RATE_LIMIT: '' })).toBe(50);
  expect(sessionRateLimitFromEnv({ GALIOT_SESSION_RATE_LIMIT: '0' })).toBe(0);
  expect(sessionRateLimitFromEnv({ GALIOT_SESSION_RATE_LIMIT: '120' })).toBe(120);
  for (const value of ['abc', '-1', '1.5', '1e3', '12 3']) {
    expect(() => sessionRateLimitFromEnv({ GALIOT_SESSION_RATE_LIMIT: value })).toThrow('GALIOT_SESSION_RATE_LIMIT');
  }
});
