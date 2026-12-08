import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getRuntimeSettings: vi.fn(),
  prisma: {
    usageAnomalyReview: {
      updateMany: vi.fn(),
      groupBy: vi.fn(),
      count: vi.fn(),
    },
  },
}));

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/system-settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/system-settings")>();
  return {
    ...actual,
    getRuntimeSettings: mocks.getRuntimeSettings,
  };
});

import {
  archiveModerationReviewsBatch,
  autoArchiveStaleAnomalyReviews,
  getModerationReviewCounts,
  resetAutoArchiveSweepThrottle,
} from "./review-archive";

describe("review-archive", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAutoArchiveSweepThrottle();
    mocks.getRuntimeSettings.mockResolvedValue({
      moderation: {
        autoArchiveDays: 7,
      },
    });
    mocks.prisma.usageAnomalyReview.updateMany.mockResolvedValue({ count: 5 });
  });

  it("archives approved, benign shadow, and aged shadow/quarantined rows while throttling repeats", async () => {
    const now = new Date("2026-12-09T00:00:00.000Z");
    const first = await autoArchiveStaleAnomalyReviews({ now });
    expect(first).toEqual({ archivedCount: 5, autoArchiveDays: 7 });
    expect(mocks.prisma.usageAnomalyReview.updateMany).toHaveBeenCalledTimes(1);

    const callArg =
      mocks.prisma.usageAnomalyReview.updateMany.mock.calls[0]?.[0];
    expect(callArg.where.archivedAt).toBeNull();
    expect(callArg.where.OR).toEqual([
      { status: "approved" },
      {
        status: "shadow",
        consensusVerdict: "legitimate",
        votesQuarantine: 0,
        maxQuarantineProb: { lt: 0.3 },
      },
      {
        status: { in: ["shadow", "quarantined"] },
        createdAt: { lt: new Date("2026-12-02T00:00:00.000Z") },
      },
    ]);

    // Within 5-minute throttle window: no second DB call unless forced.
    const throttled = await autoArchiveStaleAnomalyReviews({
      now: new Date("2026-12-09T00:02:00.000Z"),
    });
    expect(throttled.archivedCount).toBe(0);
    expect(mocks.prisma.usageAnomalyReview.updateMany).toHaveBeenCalledTimes(1);

    const forced = await autoArchiveStaleAnomalyReviews({
      now: new Date("2026-12-09T00:02:00.000Z"),
      force: true,
    });
    expect(forced.archivedCount).toBe(5);
    expect(mocks.prisma.usageAnomalyReview.updateMany).toHaveBeenCalledTimes(2);
  });

  it("supports batch archiving resolved rows without hiding pending_review", async () => {
    await archiveModerationReviewsBatch("resolved");
    expect(mocks.prisma.usageAnomalyReview.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          archivedAt: null,
          status: { in: ["approved", "quarantined", "shadow"] },
        },
      }),
    );

    await archiveModerationReviewsBatch("all");
    expect(mocks.prisma.usageAnomalyReview.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { archivedAt: null },
      }),
    );

    await archiveModerationReviewsBatch("all", new Date(), {
      userId: "user-42",
    });
    expect(mocks.prisma.usageAnomalyReview.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { archivedAt: null, userId: "user-42" },
      }),
    );
  });

  it("aggregates active, per-status, approved, and archived counts", async () => {
    mocks.prisma.usageAnomalyReview.groupBy.mockResolvedValue([
      { status: "pending_review", _count: { _all: 2 } },
      { status: "shadow", _count: { _all: 3 } },
      { status: "quarantined", _count: { _all: 1 } },
    ]);
    mocks.prisma.usageAnomalyReview.count
      .mockResolvedValueOnce(12)
      .mockResolvedValueOnce(40);

    const counts = await getModerationReviewCounts();
    expect(counts).toEqual({
      active: 6,
      pending_review: 2,
      shadow: 3,
      quarantined: 1,
      approved: 12,
      archived: 40,
    });
  });
});
