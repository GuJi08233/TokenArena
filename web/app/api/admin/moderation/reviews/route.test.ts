import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdminApiSession: vi.fn(),
  findManyReviews: vi.fn(),
  jobStats: vi.fn(),
  autoArchiveStaleAnomalyReviews: vi.fn(),
  getModerationReviewCounts: vi.fn(),
}));

vi.mock("@/lib/admin-auth", () => ({
  requireAdminApiSession: mocks.requireAdminApiSession,
}));

vi.mock("@/lib/moderation/review-archive", () => ({
  autoArchiveStaleAnomalyReviews: mocks.autoArchiveStaleAnomalyReviews,
  getModerationReviewCounts: mocks.getModerationReviewCounts,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $queryRaw: mocks.jobStats,
    usageAnomalyReview: {
      findMany: mocks.findManyReviews,
    },
  },
}));

import { GET } from "./route";

describe("admin moderation reviews route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.jobStats.mockResolvedValue([
      { total: 4, running: 1, retrying: 2, oldestQueuedAt: null },
    ]);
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
    mocks.autoArchiveStaleAnomalyReviews.mockResolvedValue({
      archivedCount: 0,
      autoArchiveDays: 7,
    });
    mocks.getModerationReviewCounts.mockResolvedValue({
      active: 1,
      pending_review: 1,
      shadow: 0,
      quarantined: 0,
      approved: 0,
      archived: 3,
    });
    mocks.findManyReviews.mockResolvedValue([
      {
        id: "rev-1",
        userId: "user-1",
        status: "pending_review",
        consensusVerdict: "suspected_fraud",
        maxQuarantineProb: 0.91,
        votesQuarantine: 2,
        modelCount: 3,
        triggeredReason: "batch_total_tokens_ge_50m",
        featuresJson: { batchTotalTokens: 123_456_789 },
        providerResultsJson: [],
        archivedAt: null,
        user: {
          id: "user-1",
          name: "Alice",
          username: "alice",
          image: null,
        },
      },
    ]);
  });

  it("returns 403 when non-admin requests reviews", async () => {
    mocks.requireAdminApiSession.mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json(
        { error: "FORBIDDEN" },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      ),
    });

    const response = await GET(
      new Request("https://arena.example/api/admin/moderation/reviews"),
    );

    expect(response.status).toBe(403);
    expect(mocks.jobStats).not.toHaveBeenCalled();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.findManyReviews).not.toHaveBeenCalled();
  });

  it("returns 400 for invalid status filter", async () => {
    const response = await GET(
      new Request(
        "https://arena.example/api/admin/moderation/reviews?status=invalid",
      ),
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.findManyReviews).not.toHaveBeenCalled();
  });

  it("filters unarchived pending reviews and returns counts and autoArchiveDays", async () => {
    const response = await GET(
      new Request(
        "https://arena.example/api/admin/moderation/reviews?status=pending_review&limit=250",
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.findManyReviews).toHaveBeenCalledWith({
      where: { status: "pending_review", archivedAt: null },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: 100,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            username: true,
            image: true,
          },
        },
      },
    });

    const body = await response.json();
    expect(body.reviews).toHaveLength(1);
    expect(body.reviews[0].user.username).toBe("alice");
    expect(body.counts.archived).toBe(3);
    expect(body.jobs).toMatchObject({ total: 4, running: 1, retrying: 2 });
    expect(body.autoArchiveDays).toBe(7);
  });

  it("supports active, archived, and all status filters", async () => {
    await GET(
      new Request(
        "https://arena.example/api/admin/moderation/reviews?status=active",
      ),
    );
    expect(mocks.findManyReviews).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { archivedAt: null },
      }),
    );

    await GET(
      new Request(
        "https://arena.example/api/admin/moderation/reviews?status=archived",
      ),
    );
    expect(mocks.findManyReviews).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { archivedAt: { not: null } },
      }),
    );

    await GET(
      new Request("https://arena.example/api/admin/moderation/reviews"),
    );
    expect(mocks.findManyReviews).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: undefined,
        take: 50,
      }),
    );
  });

  it("supports offset pagination and user search query q", async () => {
    const response = await GET(
      new Request(
        "https://arena.example/api/admin/moderation/reviews?status=pending_review&limit=25&offset=50&q=alice",
      ),
    );

    expect(response.status).toBe(200);
    expect(mocks.findManyReviews).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          status: "pending_review",
          archivedAt: null,
          user: {
            OR: [
              { username: { contains: "alice", mode: "insensitive" } },
              { name: { contains: "alice", mode: "insensitive" } },
              { id: "alice" },
            ],
          },
        },
        skip: 50,
        take: 25,
      }),
    );

    const body = await response.json();
    expect(body.offset).toBe(50);
    expect(body.limit).toBe(25);
    expect(body.hasMore).toBe(false);
  });
});
