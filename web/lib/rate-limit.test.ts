import { describe, expect, it } from "vitest";
import {
  createRateLimitResponse,
  ingestDeleteRateLimiter,
  ingestPostRateLimiter,
  resetRateLimiters,
  SlidingWindowRateLimiter,
  usageKeyCreateRateLimiter,
  usagePreferencesPatchRateLimiter,
  usageSettingsRateLimiter,
  wechatShareTicketRateLimiter,
} from "./rate-limit";

describe("SlidingWindowRateLimiter", () => {
  it("allows requests within the window and blocks once the limit is reached", () => {
    const limiter = new SlidingWindowRateLimiter({
      limit: 3,
      windowMs: 60_000,
    });
    const start = 1_000_000;

    expect(limiter.check("user-1", start)).toEqual({
      allowed: true,
      limit: 3,
      remaining: 2,
      retryAfterSeconds: 0,
      resetAt: start + 60_000,
    });
    expect(limiter.check("user-1", start + 1_000).remaining).toBe(1);
    expect(limiter.check("user-1", start + 2_000).remaining).toBe(0);

    const blocked = limiter.check("user-1", start + 10_000);
    expect(blocked).toEqual({
      allowed: false,
      limit: 3,
      remaining: 0,
      retryAfterSeconds: 50,
      resetAt: start + 60_000,
    });
  });

  it("slides the window forward as older hits expire", () => {
    const limiter = new SlidingWindowRateLimiter({
      limit: 2,
      windowMs: 10_000,
    });
    const start = 50_000;

    expect(limiter.check("user-1", start).allowed).toBe(true);
    expect(limiter.check("user-1", start + 5_000).allowed).toBe(true);
    expect(limiter.check("user-1", start + 9_999).allowed).toBe(false);
    // At start + 10_000, the first timestamp expires while the second remains.
    const allowedAgain = limiter.check("user-1", start + 10_000);
    expect(allowedAgain.allowed).toBe(true);
    expect(allowedAgain.remaining).toBe(0);
  });

  it("isolates limits per key and bounds stored keys", () => {
    const limiter = new SlidingWindowRateLimiter({
      limit: 1,
      windowMs: 60_000,
      maxKeys: 2,
    });

    expect(limiter.check("a", 1_000).allowed).toBe(true);
    expect(limiter.check("b", 1_000).allowed).toBe(true);
    expect(limiter.check("a", 1_001).allowed).toBe(false);
    // Inserting a third key evicts the oldest key ("b" since "a" was touched).
    expect(limiter.check("c", 1_002).allowed).toBe(true);
    expect(limiter.check("b", 1_003).allowed).toBe(true);
  });

  it("prunes expired entries before LRU eviction so active blocked windows stay enforced", () => {
    const limiter = new SlidingWindowRateLimiter({
      limit: 1,
      windowMs: 10_000,
      maxKeys: 2,
    });

    expect(limiter.check("a", 1_000).allowed).toBe(true);
    expect(limiter.check("b", 5_000).allowed).toBe(true);
    // Touching "a" at t=9_000 makes "b" the LRU head even though "a" expires first (at t=11_000).
    expect(limiter.check("a", 9_000).allowed).toBe(false);

    // At t=12_000, "a" is expired while "b" is still active until t=15_000.
    // Inserting "c" must prune expired "a" rather than evicting active "b".
    expect(limiter.check("c", 12_000).allowed).toBe(true);
    expect(limiter.check("b", 12_001).allowed).toBe(false);
  });

  it("clears built-in route limiters via resetRateLimiters", () => {
    ingestPostRateLimiter.check("u", 1_000);
    ingestDeleteRateLimiter.check("u", 1_000);
    usageKeyCreateRateLimiter.check("u", 1_000);
    usageSettingsRateLimiter.check("u", 1_000);
    usagePreferencesPatchRateLimiter.check("u", 1_000);
    wechatShareTicketRateLimiter.check("u", 1_000);

    resetRateLimiters();

    expect(ingestPostRateLimiter.check("u", 1_001).remaining).toBe(
      ingestPostRateLimiter.limit - 1,
    );
    expect(ingestDeleteRateLimiter.check("u", 1_001).remaining).toBe(
      ingestDeleteRateLimiter.limit - 1,
    );
    expect(usageKeyCreateRateLimiter.check("u", 1_001).remaining).toBe(
      usageKeyCreateRateLimiter.limit - 1,
    );
    expect(usageSettingsRateLimiter.check("u", 1_001).remaining).toBe(
      usageSettingsRateLimiter.limit - 1,
    );
    expect(usagePreferencesPatchRateLimiter.check("u", 1_001).remaining).toBe(
      usagePreferencesPatchRateLimiter.limit - 1,
    );
    expect(wechatShareTicketRateLimiter.check("u", 1_001).remaining).toBe(
      wechatShareTicketRateLimiter.limit - 1,
    );
  });

  it("formats a 429 response with Retry-After and no-store headers", async () => {
    const response = createRateLimitResponse({
      allowed: false,
      limit: 10,
      remaining: 0,
      retryAfterSeconds: 42,
      resetAt: 1_042_000,
    });

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("42");
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      error: "RATE_LIMITED",
      retryAfterSeconds: 42,
    });
  });
});
