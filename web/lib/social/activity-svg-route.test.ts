import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PUBLIC_SVG_IP_RATE_LIMIT,
  resetSocialRouteGuards,
} from "@/lib/social/route-guards";

const mocks = vi.hoisted(() => ({
  getPublicProfileActivityShareData: vi.fn(),
}));

vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));

vi.mock("@/lib/social/queries", () => ({
  getPublicProfileActivityShareData: mocks.getPublicProfileActivityShareData,
}));

function sampleActivityData() {
  return {
    username: "alice",
    timezone: "UTC",
    heatmap: [
      {
        date: "2026-09-01",
        activeSeconds: 60,
        sessions: 1,
        totalTokens: 10,
        level: 4,
      },
    ],
    summary: { activeDays: 1, activeSeconds: 60 },
  };
}

describe("activity svg route", () => {
  // 首次加载路由会转换整棵依赖树，全量并行时可能超过单个用例 5 秒的超时。
  beforeAll(async () => {
    await import("@/app/[locale]/u/[username]/activity.svg/route");
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
    resetSocialRouteGuards();
  });

  it("serves the heatmap under a restrictive sandbox CSP", async () => {
    mocks.getPublicProfileActivityShareData.mockResolvedValue(
      sampleActivityData(),
    );

    const { GET } = await import(
      "@/app/[locale]/u/[username]/activity.svg/route"
    );
    const response = await GET(
      new Request("https://example.com/en/u/alice/activity.svg"),
      { params: Promise.resolve({ locale: "en", username: "alice" }) },
    );

    expect(response.headers.get("content-type")).toContain("image/svg+xml");
    expect(response.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=300, s-maxage=300",
    );
    await expect(response.text()).resolves.toContain("activityTitle");
  });

  it("answers 404 for a locale the app does not serve", async () => {
    // Each distinct BCP 47 tag used to leave a cached formatter behind, and a
    // malformed one threw a RangeError while rendering.
    mocks.getPublicProfileActivityShareData.mockClear();
    const { GET } = await import(
      "@/app/[locale]/u/[username]/activity.svg/route"
    );

    for (const locale of ["en-x-abc12345", "foo_bar", "fr"]) {
      await expect(
        GET(new Request(`https://example.com/${locale}/u/alice/activity.svg`), {
          params: Promise.resolve({ locale, username: "alice" }),
        }),
      ).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
    }
    expect(mocks.getPublicProfileActivityShareData).not.toHaveBeenCalled();
  });

  it("answers 404 for invalid usernames before touching Postgres", async () => {
    const { GET } = await import(
      "@/app/[locale]/u/[username]/activity.svg/route"
    );

    for (const username of [
      "ab",
      "a".repeat(31),
      "bad-user",
      "a".repeat(200),
    ]) {
      await expect(
        GET(
          new Request(
            `https://example.com/en/u/${encodeURIComponent(username)}/activity.svg`,
          ),
          { params: Promise.resolve({ locale: "en", username }) },
        ),
      ).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
    }
    expect(mocks.getPublicProfileActivityShareData).not.toHaveBeenCalled();
  });

  it("caches and deduplicates canonical (username, locale, theme) ignoring cache-busters", async () => {
    let release!: () => void;
    mocks.getPublicProfileActivityShareData.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(sampleActivityData());
        }),
    );

    const { GET } = await import(
      "@/app/[locale]/u/[username]/activity.svg/route"
    );
    const req1 = GET(
      new Request("https://example.com/en/u/alice/activity.svg?cb=1"),
      { params: Promise.resolve({ locale: "en", username: "alice" }) },
    );
    const req2 = GET(
      new Request("https://example.com/en/u/alice/activity.svg?cb=2"),
      { params: Promise.resolve({ locale: "en", username: "alice" }) },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    const [res1, res2] = await Promise.all([req1, req2]);

    expect(mocks.getPublicProfileActivityShareData).toHaveBeenCalledTimes(1);
    await expect(res1.text()).resolves.toContain("activityTitle");
    await expect(res2.text()).resolves.toContain("activityTitle");

    // Follow-up cache-busted request serves from TTL cache.
    const res3 = await GET(
      new Request("https://example.com/en/u/alice/activity.svg?cb=999"),
      { params: Promise.resolve({ locale: "en", username: "alice" }) },
    );
    expect(res3.status).toBe(200);
    expect(mocks.getPublicProfileActivityShareData).toHaveBeenCalledTimes(1);
  });

  it("rate limits excessive activity svg requests per IP with 429", async () => {
    mocks.getPublicProfileActivityShareData.mockResolvedValue(
      sampleActivityData(),
    );

    const { GET } = await import(
      "@/app/[locale]/u/[username]/activity.svg/route"
    );

    for (let i = 0; i < PUBLIC_SVG_IP_RATE_LIMIT.limit; i += 1) {
      const res = await GET(
        new Request(`https://example.com/en/u/alice/activity.svg?cb=${i}`, {
          headers: { "x-real-ip": "198.51.100.7" },
        }),
        { params: Promise.resolve({ locale: "en", username: "alice" }) },
      );
      expect(res.status).toBe(200);
    }

    const blocked = await GET(
      new Request("https://example.com/en/u/alice/activity.svg?cb=over", {
        headers: { "x-real-ip": "198.51.100.7" },
      }),
      { params: Promise.resolve({ locale: "en", username: "alice" }) },
    );
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    await expect(blocked.json()).resolves.toMatchObject({
      error: "RATE_LIMITED",
    });
  });
});
