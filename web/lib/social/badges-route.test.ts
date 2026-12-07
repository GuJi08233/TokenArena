import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PUBLIC_SVG_IP_RATE_LIMIT,
  resetSocialRouteGuards,
} from "@/lib/social/route-guards";

const mocks = vi.hoisted(() => ({
  getPublicBadgeData: vi.fn(),
}));

vi.mock("@/lib/social/badges", async () => {
  const actual = await vi.importActual<typeof import("@/lib/social/badges")>(
    "@/lib/social/badges",
  );

  return {
    ...actual,
    getPublicBadgeData: mocks.getPublicBadgeData,
  };
});

describe("badge route", () => {
  // 首次加载路由会转换整棵依赖树，全量并行时可能超过单个用例 5 秒的超时。
  beforeAll(async () => {
    await import("@/app/api/badges/[username]/route");
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
    resetSocialRouteGuards();
  });

  it("returns svg for a public metric and passes requested metric to loader", async () => {
    mocks.getPublicBadgeData.mockResolvedValue({
      kind: "ok",
      data: {
        username: "alice",
        publicProfileEnabled: true,
        totalTokens: 123456,
        estimatedCostUsd: 4.2,
        activeSeconds: 7200,
        totalSeconds: 10800,
        sessions: 3,
        currentStreakDays: 5,
      },
    });

    const { GET } = await import("@/app/api/badges/[username]/route");
    const response = await GET(
      new Request(
        "https://example.com/api/badges/alice?metric=tokens&style=plastic",
      ),
      { params: Promise.resolve({ username: "alice" }) } as never,
    );

    expect(response.status).toBe(200);
    expect(mocks.getPublicBadgeData).toHaveBeenCalledWith({
      username: "alice",
      metric: "tokens",
    });
    expect(response.headers.get("content-type")).toContain("image/svg+xml");
    const svg = await response.text();
    expect(svg).toContain("TokenArena tokens: 123.5K");
    expect(svg).toContain(">tokens<");
    expect(svg).toContain("linearGradient");
  });

  it("returns 400 for invalid metric", async () => {
    const { GET } = await import("@/app/api/badges/[username]/route");
    const response = await GET(
      new Request("https://example.com/api/badges/alice?metric=invalid"),
      { params: Promise.resolve({ username: "alice" }) } as never,
    );

    expect(response.status).toBe(400);
    expect(mocks.getPublicBadgeData).not.toHaveBeenCalled();
  });

  it("rejects usernames outside 3..30 chars or invalid charset before touching Postgres", async () => {
    const { GET } = await import("@/app/api/badges/[username]/route");

    for (const badUsername of [
      "ab",
      "a".repeat(31),
      "bad-name",
      "a".repeat(200),
    ]) {
      const response = await GET(
        new Request(
          `https://example.com/api/badges/${encodeURIComponent(badUsername)}?metric=tokens`,
        ),
        { params: Promise.resolve({ username: badUsername }) } as never,
      );
      expect(response.status).toBe(400);
    }

    expect(mocks.getPublicBadgeData).not.toHaveBeenCalled();
  });

  it("returns private placeholder badge", async () => {
    mocks.getPublicBadgeData.mockResolvedValue({
      kind: "private",
      username: "alice",
    });

    const { GET } = await import("@/app/api/badges/[username]/route");
    const response = await GET(
      new Request("https://example.com/api/badges/alice?metric=cost"),
      { params: Promise.resolve({ username: "alice" }) } as never,
    );

    await expect(response.text()).resolves.toContain(">unavailable<");
    // A profile turned private must not linger in shared caches.
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=300, s-maxage=300",
    );
  });

  it("escapes a hostile label, strips XML control chars, caps label length, and serves strict sandbox CSP", async () => {
    mocks.getPublicBadgeData.mockResolvedValue({
      kind: "private",
      username: "alice",
    });

    const { GET } = await import("@/app/api/badges/[username]/route");
    const label = encodeURIComponent('"\u0000><script>alert(1)</script>');
    const response = await GET(
      new Request(
        `https://example.com/api/badges/alice?metric=tokens&label=${label}`,
      ),
      { params: Promise.resolve({ username: "alice" }) } as never,
    );

    const svg = await response.text();
    expect(svg).not.toContain("<script");
    expect(svg).not.toContain("\u0000");
    expect(svg).toContain(
      'aria-label="TokenArena &quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;: unavailable"',
    );
    expect(response.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");

    // Labels longer than 64 characters are truncated cleanly.
    const longLabel = "x".repeat(120);
    const longRes = await GET(
      new Request(
        `https://example.com/api/badges/alice?metric=tokens&label=${longLabel}`,
      ),
      { params: Promise.resolve({ username: "alice" }) } as never,
    );
    const longSvg = await longRes.text();
    expect(longSvg).toContain(`>${"x".repeat(64)}<`);
    expect(longSvg).not.toContain("x".repeat(65));
  });

  it("caches and deduplicates canonical (username, metric) across cache-busting query params", async () => {
    let release!: () => void;
    mocks.getPublicBadgeData.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              kind: "ok",
              data: {
                username: "alice",
                publicProfileEnabled: true,
                totalTokens: 5000,
                estimatedCostUsd: 0,
                activeSeconds: 0,
                totalSeconds: 0,
                sessions: 0,
                currentStreakDays: 0,
              },
            });
        }),
    );

    const { GET } = await import("@/app/api/badges/[username]/route");
    const req1 = GET(
      new Request(
        "https://example.com/api/badges/alice?metric=tokens&cb=1&label=first",
      ),
      { params: Promise.resolve({ username: "alice" }) } as never,
    );
    const req2 = GET(
      new Request(
        "https://example.com/api/badges/alice?metric=tokens&cb=2&label=second",
      ),
      { params: Promise.resolve({ username: "alice" }) } as never,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    const [res1, res2] = await Promise.all([req1, req2]);

    expect(mocks.getPublicBadgeData).toHaveBeenCalledTimes(1);
    await expect(res1.text()).resolves.toContain(">first<");
    await expect(res2.text()).resolves.toContain(">second<");

    // Subsequent cache-busted hit still uses TTL cache without hitting DB.
    const res3 = await GET(
      new Request(
        "https://example.com/api/badges/alice?metric=tokens&cb=999&label=third",
      ),
      { params: Promise.resolve({ username: "alice" }) } as never,
    );
    expect(res3.status).toBe(200);
    await expect(res3.text()).resolves.toContain(">third<");
    expect(mocks.getPublicBadgeData).toHaveBeenCalledTimes(1);
  });

  it("rate limits excessive badge requests per IP with 429 and Retry-After", async () => {
    mocks.getPublicBadgeData.mockResolvedValue({
      kind: "private",
      username: "alice",
    });

    const { GET } = await import("@/app/api/badges/[username]/route");

    for (let i = 0; i < PUBLIC_SVG_IP_RATE_LIMIT.limit; i += 1) {
      const res = await GET(
        new Request(
          `https://example.com/api/badges/alice?metric=tokens&cb=${i}`,
          { headers: { "x-forwarded-for": "203.0.113.10, 10.0.0.1" } },
        ),
        { params: Promise.resolve({ username: "alice" }) } as never,
      );
      expect(res.status).toBe(200);
    }

    const blocked = await GET(
      new Request(
        "https://example.com/api/badges/alice?metric=tokens&cb=over",
        {
          headers: { "x-forwarded-for": "203.0.113.10, 10.0.0.1" },
        },
      ),
      { params: Promise.resolve({ username: "alice" }) } as never,
    );
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    await expect(blocked.json()).resolves.toMatchObject({
      error: "RATE_LIMITED",
    });
  });
});
