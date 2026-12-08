import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdminApiSession: vi.fn(),
  isEnvAdmin: vi.fn(),
  findManyUsers: vi.fn(),
  countUsers: vi.fn(),
}));

vi.mock("@/lib/admin-auth", () => ({
  requireAdminApiSession: mocks.requireAdminApiSession,
  isEnvAdmin: mocks.isEnvAdmin,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findMany: mocks.findManyUsers,
      count: mocks.countUsers,
    },
  },
}));

import { GET } from "./route";

describe("admin users route", () => {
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
    mocks.isEnvAdmin.mockReturnValue(false);
    mocks.findManyUsers.mockResolvedValue([
      {
        id: "user-1",
        name: "Alice",
        username: "alice",
        email: "alice@example.com",
        role: "user",
        createdAt: new Date("2026-12-01T00:00:00.000Z"),
        leaderboardExclusions: [],
        _count: { anomalyReviews: 2 },
      },
    ]);
    mocks.countUsers.mockResolvedValue(75);
  });

  it("returns 403 for non-admin requests", async () => {
    mocks.requireAdminApiSession.mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json(
        { error: "FORBIDDEN" },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      ),
    });

    const response = await GET(
      new Request("https://arena.example/api/admin/users"),
    );

    expect(response.status).toBe(403);
    expect(mocks.findManyUsers).not.toHaveBeenCalled();
  });

  it("supports search q, limit, offset, and returns total and hasMore", async () => {
    const response = await GET(
      new Request(
        "https://arena.example/api/admin/users?q=alice&limit=25&offset=50",
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.findManyUsers).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { username: { contains: "alice", mode: "insensitive" } },
            { name: { contains: "alice", mode: "insensitive" } },
            { email: { contains: "alice", mode: "insensitive" } },
          ],
        },
        skip: 50,
        take: 25,
      }),
    );

    const body = await response.json();
    expect(body.users).toHaveLength(1);
    expect(body.total).toBe(75);
    expect(body.offset).toBe(50);
    expect(body.limit).toBe(25);
    expect(body.hasMore).toBe(true);
  });
});
