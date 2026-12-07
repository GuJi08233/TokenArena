import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  after: vi.fn(),
  getOptionalSession: vi.fn(),
  getStoredAchievementSummary: vi.fn(),
  synchronizeAchievementsInBackground: vi.fn(),
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: mocks.after,
}));
vi.mock("@/lib/session", () => ({
  getOptionalSession: mocks.getOptionalSession,
}));
vi.mock("@/lib/achievements/queries", async () => {
  const { SlidingWindowRateLimiter } = await import("@/lib/rate-limit");
  return {
    achievementSummaryRateLimiter: new SlidingWindowRateLimiter({
      limit: 30,
      windowMs: 60_000,
    }),
    getStoredAchievementSummary: mocks.getStoredAchievementSummary,
    synchronizeAchievementsInBackground:
      mocks.synchronizeAchievementsInBackground,
  };
});

import { achievementSummaryRateLimiter } from "@/lib/achievements/queries";
import { GET } from "./route";

const SAMPLE_SUMMARY = {
  timezone: "UTC",
  score: 120,
  level: 2,
  unlockedCount: 3,
  totalCount: 58,
  currentStreak: 4,
  recentUnlocks: [],
  nextTargets: [],
  currentPersona: null,
};

describe("GET /api/achievements/summary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    achievementSummaryRateLimiter.reset();
    mocks.getOptionalSession.mockResolvedValue({
      user: { id: "user-alice" },
    });
    mocks.getStoredAchievementSummary.mockResolvedValue({
      data: SAMPLE_SUMMARY,
      needsRefresh: false,
    });
    mocks.synchronizeAchievementsInBackground.mockResolvedValue(undefined);
  });

  it("returns 401 with Cache-Control: no-store when unauthenticated", async () => {
    mocks.getOptionalSession.mockResolvedValue(null);

    const response = await GET();

    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ error: "UNAUTHORIZED" });
    expect(mocks.getStoredAchievementSummary).not.toHaveBeenCalled();
  });

  it("serves fresh stored summary with Cache-Control: no-store without scheduling background refresh", async () => {
    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual(SAMPLE_SUMMARY);
    expect(mocks.getStoredAchievementSummary).toHaveBeenCalledWith(
      "user-alice",
    );
    expect(mocks.after).not.toHaveBeenCalled();
    expect(mocks.synchronizeAchievementsInBackground).not.toHaveBeenCalled();
  });

  it("schedules background single-flight refresh via after() when stored summary is stale", async () => {
    mocks.getStoredAchievementSummary.mockResolvedValue({
      data: SAMPLE_SUMMARY,
      needsRefresh: true,
    });

    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual(SAMPLE_SUMMARY);
    expect(mocks.after).toHaveBeenCalledOnce();
    expect(mocks.synchronizeAchievementsInBackground).not.toHaveBeenCalled();

    const [scheduled] = mocks.after.mock.calls[0] ?? [];
    await scheduled();
    expect(mocks.synchronizeAchievementsInBackground).toHaveBeenCalledWith(
      "user-alice",
      "manual",
    );
  });

  it("enforces per-user sliding-window rate limit with 429, Retry-After, and no-store", async () => {
    for (let i = 0; i < 30; i += 1) {
      const response = await GET();
      expect(response.status).toBe(200);
    }

    const blocked = await GET();
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("cache-control")).toBe("no-store");
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    await expect(blocked.json()).resolves.toMatchObject({
      error: "RATE_LIMITED",
    });
    expect(mocks.getStoredAchievementSummary).toHaveBeenCalledTimes(30);
  });
});
