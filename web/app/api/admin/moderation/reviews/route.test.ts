import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdminApiSession: vi.fn(),
  findManyReviews: vi.fn(),
}));

vi.mock("@/lib/admin-auth", () => ({
  requireAdminApiSession: mocks.requireAdminApiSession,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    usageAnomalyReview: {
      findMany: mocks.findManyReviews,
    },
  },
}));

import { GET } from "./route";

describe("admin moderation reviews route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
    mocks.findManyReviews.mockResolvedValue([
      {
        id: "rev-1",
        userId: "user-1",
        status: "pending_review",
        consensusVerdict: "quarantine",
        maxQuarantineProb: 0.91,
        votesQuarantine: 2,
        modelCount: 3,
        triggeredReason: "spike",
        featuresJson: { totalTokens: 123456 },
        providerResultsJson: [],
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

  it("filters by status and respects capped limit", async () => {
    const response = await GET(
      new Request(
        "https://arena.example/api/admin/moderation/reviews?status=pending_review&limit=250",
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.findManyReviews).toHaveBeenCalledWith({
      where: { status: "pending_review" },
      orderBy: { createdAt: "desc" },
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
  });

  it("returns all reviews when status=all or omitted", async () => {
    const response = await GET(
      new Request("https://arena.example/api/admin/moderation/reviews"),
    );

    expect(response.status).toBe(200);
    expect(mocks.findManyReviews).toHaveBeenCalledWith(
      expect.objectContaining({
        where: undefined,
        take: 50,
      }),
    );
  });
});
