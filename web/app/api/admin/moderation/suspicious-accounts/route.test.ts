import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdminApiSession: vi.fn(),
  listSuspiciousAccounts: vi.fn(),
}));

vi.mock("@/lib/admin-auth", () => ({
  requireAdminApiSession: mocks.requireAdminApiSession,
}));

vi.mock("@/lib/moderation/suspicious-accounts", () => ({
  listSuspiciousAccounts: mocks.listSuspiciousAccounts,
}));

import { GET } from "./route";

describe("admin moderation suspicious-accounts route", () => {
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
    mocks.listSuspiciousAccounts.mockResolvedValue({
      accounts: [],
      counts: { pending: 0, recommended: 0, excluded: 0, all: 0 },
      total: 0,
      hasMore: false,
      limit: 50,
      offset: 0,
    });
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
      new Request(
        "https://arena.example/api/admin/moderation/suspicious-accounts",
      ),
    );
    expect(response.status).toBe(403);
    expect(mocks.listSuspiciousAccounts).not.toHaveBeenCalled();
  });

  it("returns 400 for invalid filter", async () => {
    const response = await GET(
      new Request(
        "https://arena.example/api/admin/moderation/suspicious-accounts?filter=bogus",
      ),
    );
    expect(response.status).toBe(400);
    expect(mocks.listSuspiciousAccounts).not.toHaveBeenCalled();
  });

  it("forwards validated filter, q, limit, and offset to listSuspiciousAccounts", async () => {
    const response = await GET(
      new Request(
        "https://arena.example/api/admin/moderation/suspicious-accounts?filter=recommended&q=alice&limit=20&offset=40",
      ),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.listSuspiciousAccounts).toHaveBeenCalledWith({
      filter: "recommended",
      query: "alice",
      limit: 20,
      offset: 40,
    });
  });
});
