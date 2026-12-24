import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdminApiSession: vi.fn(),
  applyLeaderboardExclusionAndRecompute: vi.fn(),
  revokeLeaderboardExclusionAndRecompute: vi.fn(),
  prisma: {
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    moderationJob: { findFirst: vi.fn().mockResolvedValue(null) },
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

  const updatedAt = new Date("2026-12-10T15:10:00Z");
  const review = {
    id: "rev-1",
    userId: "user-rina",
    source: "dsh",
    inputHash: null,
    updatedAt,
    windowStart: new Date("2026-12-09T17:30:00Z"),
    windowEnd: new Date("2026-12-10T15:00:00Z"),
    status: "quarantined",
    triggeredReason: "batch_total_tokens_ge_50m",
  };
  function post(body: unknown) {
    return POST(
      new Request("https://arena.example/api/admin/moderation/reviews/rev-1", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: review.id }) },
    );
  }

  it("revokes only exclusions linked to the approved review, including legacy records", async () => {
    mocks.prisma.usageAnomalyReview.findUnique.mockResolvedValue(review);
    mocks.prisma.usageAnomalyReview.update.mockResolvedValueOnce({
      ...review,
      status: "approved",
    });
    mocks.prisma.leaderboardExclusion.findMany.mockResolvedValueOnce([
      { id: "ex-1" },
    ]);
    const response = await post({
      action: "approve",
      inputHash: null,
      updatedAt,
    });
    expect(response.status).toBe(200);
    expect(mocks.prisma.leaderboardExclusion.findMany).toHaveBeenCalledWith({
      where: {
        userId: review.userId,
        source: "dsh",
        reviewId: review.id,
        active: true,
      },
      select: { id: true },
    });
    expect(mocks.revokeLeaderboardExclusionAndRecompute).toHaveBeenCalledOnce();
    expect(mocks.revokeLeaderboardExclusionAndRecompute).toHaveBeenCalledWith(
      "ex-1",
      mocks.prisma,
    );
    expect(mocks.prisma.usageAnomalyReview.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    "approve",
    "dismiss",
    "quarantine",
    "archive",
    "unarchive",
  ])("rejects %s without the original version or after a new verdict", async (action) => {
    mocks.prisma.usageAnomalyReview.findUnique.mockResolvedValue(review);
    for (const body of [
      { action },
      { action, updatedAt, inputHash: "a".repeat(64) },
      { action, inputHash: null, updatedAt: new Date(0) },
    ]) {
      const response = await post(body);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "REVIEW_CONFLICT" });
    }
    expect(mocks.prisma.usageAnomalyReview.update).not.toHaveBeenCalled();
    expect(mocks.revokeLeaderboardExclusionAndRecompute).not.toHaveBeenCalled();
  });

  it("checks the locked record if evidence changed while waiting for the user lock", async () => {
    mocks.prisma.usageAnomalyReview.findUnique
      .mockResolvedValueOnce(review)
      .mockResolvedValueOnce({ ...review, inputHash: "b".repeat(64) });
    const response = await post({
      action: "approve",
      inputHash: null,
      updatedAt,
    });
    expect(response.status).toBe(409);
    expect(mocks.prisma.usageAnomalyReview.update).not.toHaveBeenCalled();
  });
});
