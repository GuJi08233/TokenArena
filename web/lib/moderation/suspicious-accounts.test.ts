import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $queryRaw: mocks.queryRaw,
  },
}));

import { listSuspiciousAccounts } from "./suspicious-accounts";

describe("suspicious-accounts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.queryRaw.mockResolvedValue([
      {
        userId: "u-minor",
        name: "Minor User",
        username: "minor",
        email: "minor@example.com",
        image: null,
        userCreatedAt: new Date("2026-01-01T00:00:00.000Z"),
        quarantinedCount: BigInt(1),
        fraudQuarantinedCount: BigInt(1),
        fraudFlaggedCount: BigInt(1),
        parserBugCount: BigInt(0),
        pendingReviewCount: BigInt(0),
        totalReviewCount: BigInt(2),
        maxQuarantineProb: 0.85,
        latestReviewAt: new Date("2026-12-08T10:00:00.000Z"),
        activeWindowExclusionsCount: BigInt(1),
        activeWholeAccountExclusionId: null,
      },
      {
        userId: "u-high",
        name: "High Risk",
        username: "highrisk",
        email: "high@example.com",
        image: null,
        userCreatedAt: new Date("2026-12-07T00:00:00.000Z"),
        quarantinedCount: BigInt(6),
        fraudQuarantinedCount: BigInt(4),
        fraudFlaggedCount: BigInt(6),
        parserBugCount: BigInt(1),
        pendingReviewCount: BigInt(0),
        totalReviewCount: BigInt(8),
        maxQuarantineProb: 0.97,
        latestReviewAt: new Date("2026-12-08T12:00:00.000Z"),
        activeWindowExclusionsCount: BigInt(6),
        activeWholeAccountExclusionId: null,
      },
      {
        userId: "u-excluded",
        name: "Already Excluded",
        username: "excluded_user",
        email: "ex@example.com",
        image: null,
        userCreatedAt: new Date("2026-12-05T00:00:00.000Z"),
        quarantinedCount: BigInt(40),
        fraudQuarantinedCount: BigInt(40),
        fraudFlaggedCount: BigInt(132),
        parserBugCount: BigInt(8),
        pendingReviewCount: BigInt(0),
        totalReviewCount: BigInt(146),
        maxQuarantineProb: 0.99,
        latestReviewAt: new Date("2026-12-08T22:00:00.000Z"),
        activeWindowExclusionsCount: BigInt(40),
        activeWholeAccountExclusionId: "excl-whole-1",
      },
    ]);
  });

  it("ranks recommended unexcluded accounts first and computes accurate counts", async () => {
    const result = await listSuspiciousAccounts({ filter: "pending" });

    expect(result.counts).toEqual({
      pending: 2,
      recommended: 1,
      excluded: 1,
      all: 3,
    });
    expect(result.total).toBe(2);
    expect(result.accounts.map((a) => a.user.username)).toEqual([
      "highrisk",
      "minor",
    ]);
    expect(result.accounts[0]?.recommendedWholeExclude).toBe(true);
    expect(result.accounts[1]?.recommendedWholeExclude).toBe(false);
  });

  it("supports recommended, excluded, search query, and offset pagination", async () => {
    const recommended = await listSuspiciousAccounts({ filter: "recommended" });
    expect(recommended.accounts.map((a) => a.user.username)).toEqual([
      "highrisk",
    ]);

    const excluded = await listSuspiciousAccounts({ filter: "excluded" });
    expect(excluded.accounts.map((a) => a.user.username)).toEqual([
      "excluded_user",
    ]);
    expect(excluded.accounts[0]?.isWholeAccountExcluded).toBe(true);
    expect(excluded.accounts[0]?.recommendedWholeExclude).toBe(false);

    const searched = await listSuspiciousAccounts({
      filter: "all",
      query: "minor",
    });
    expect(searched.accounts.map((a) => a.user.username)).toEqual(["minor"]);

    const paged = await listSuspiciousAccounts({
      filter: "all",
      limit: 1,
      offset: 1,
    });
    expect(paged.total).toBe(3);
    expect(paged.hasMore).toBe(true);
    expect(paged.accounts).toHaveLength(1);

    // Approved reviews must not remain counted as fraud flags.
    const sqlStmt = mocks.queryRaw.mock.calls[0]?.[0] as { sql: string };
    expect(sqlStmt.sql).toContain("r.\"status\" <> 'approved'");
  });
});
