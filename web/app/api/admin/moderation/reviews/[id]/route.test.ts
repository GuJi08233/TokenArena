import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdminApiSession: vi.fn(),
  applyLeaderboardExclusionAndRecompute: vi.fn(),
  revokeLeaderboardExclusionAndRecompute: vi.fn(),
  prisma: {
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    usageAnomalyReview: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    leaderboardExclusion: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
  },
}));

vi.mock("@/lib/admin-auth", () => ({
  requireAdminApiSession: mocks.requireAdminApiSession,
}));

vi.mock("@/lib/leaderboard/exclusions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/leaderboard/exclusions")>();
  return {
    ...actual,
    applyLeaderboardExclusionAndRecompute:
      mocks.applyLeaderboardExclusionAndRecompute,
    revokeLeaderboardExclusionAndRecompute:
      mocks.revokeLeaderboardExclusionAndRecompute,
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: mocks.prisma,
}));

import { POST } from "./route";

describe("admin moderation review action route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prisma.$transaction.mockImplementation((fn) => fn(mocks.prisma));
    mocks.requireAdminApiSession.mockResolvedValue({
      ok: true,
      session: {
        user: {
          id: "admin-1",
          email: "admin@example.com",
          username: "admin",
        },
      },
    });
    mocks.revokeLeaderboardExclusionAndRecompute.mockResolvedValue({
      active: false,
    });
    mocks.prisma.usageAnomalyReview.updateMany.mockResolvedValue({ count: 0 });
  });

  it("approving a review revokes both linked and substantially overlapping windowed exclusions without touching whole-account exclusions", async () => {
    const windowStart = new Date("2026-11-14T17:30:00.000Z");
    const windowEnd = new Date("2026-12-10T15:00:00.000Z");

    mocks.prisma.usageAnomalyReview.findUnique.mockResolvedValue({
      id: "rev-1",
      userId: "user-rina",
      source: "dsh",
      windowStart,
      windowEnd,
      status: "quarantined",
      triggeredReason: "batch_total_tokens_ge_50m,cross_device_exact_dup",
    });
    mocks.prisma.usageAnomalyReview.update.mockResolvedValueOnce({
      id: "rev-1",
      status: "approved",
      user: { id: "user-rina", name: "Rina", username: "rina", image: null },
    });
    mocks.prisma.leaderboardExclusion.findMany.mockResolvedValueOnce([
      // Directly linked exclusion
      {
        id: "ex-1",
        reviewId: "rev-1",
        source: "dsh",
        windowStart,
        windowEnd,
      },
      // Overlapping sibling exclusion from 30 minutes earlier
      {
        id: "ex-2",
        reviewId: "rev-2",
        source: "dsh",
        windowStart,
        windowEnd: new Date("2026-12-10T14:30:00.000Z"),
      },
      // Different source -> must stay intact
      {
        id: "ex-other-source",
        reviewId: "rev-other",
        source: "codex",
        windowStart,
        windowEnd,
      },
      // Whole-account exclusion -> must NEVER be revoked by a windowed review approval
      {
        id: "ex-whole",
        reviewId: null,
        source: null,
        windowStart: null,
        windowEnd: null,
      },
    ]);
    mocks.prisma.usageAnomalyReview.findMany.mockResolvedValueOnce([
      {
        id: "rev-2",
        windowStart,
        windowEnd: new Date("2026-12-10T14:30:00.000Z"),
      },
      {
        id: "rev-tiny",
        windowStart: new Date("2026-12-10T10:00:00.000Z"),
        windowEnd: new Date("2026-12-10T10:30:00.000Z"),
      },
    ]);

    const response = await POST(
      new Request("https://arena.example/api/admin/moderation/reviews/rev-1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve" }),
      }),
      { params: Promise.resolve({ id: "rev-1" }) },
    );

    expect(response.status).toBe(200);
    expect(mocks.revokeLeaderboardExclusionAndRecompute).toHaveBeenCalledTimes(
      2,
    );
    expect(mocks.revokeLeaderboardExclusionAndRecompute).toHaveBeenCalledWith(
      "ex-1",
      mocks.prisma,
    );
    expect(mocks.revokeLeaderboardExclusionAndRecompute).toHaveBeenCalledWith(
      "ex-2",
      mocks.prisma,
    );
    expect(
      mocks.revokeLeaderboardExclusionAndRecompute,
    ).not.toHaveBeenCalledWith("ex-other-source", mocks.prisma);
    expect(
      mocks.revokeLeaderboardExclusionAndRecompute,
    ).not.toHaveBeenCalledWith("ex-whole", mocks.prisma);

    // Sibling overlapping quarantined review is also approved & archived; tiny spike untouched.
    expect(mocks.prisma.usageAnomalyReview.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["rev-2"] } },
      data: expect.objectContaining({
        status: "approved",
        reviewedById: "admin-1",
      }),
    });
  });
});
