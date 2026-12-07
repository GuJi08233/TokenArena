import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getPricingCatalog: vi.fn().mockResolvedValue([]),
  collectAffectedLeaderboardDates: vi.fn((): Date[] => []),
  findExistingSessionStartDates: vi.fn().mockResolvedValue([]),
  invalidateLeaderboardSnapshots: vi.fn().mockResolvedValue(undefined),
  recomputeLeaderboardUserDays: vi.fn().mockResolvedValue(undefined),
  lockAdvisoryKeys: vi.fn().mockResolvedValue(undefined),
  prisma: {
    $transaction: vi.fn(),
  },
}));

vi.mock("@/lib/pricing/catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/pricing/catalog")>();
  return {
    ...actual,
    getPricingCatalog: mocks.getPricingCatalog,
  };
});
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
// The lock statement has its own tests; here it would shift every captured
// `$executeRaw` call by one.
vi.mock("@/lib/advisory-lock", () => ({
  ADVISORY_LOCK_NAMESPACE: { usageWrite: 3 },
  lockAdvisoryKeys: mocks.lockAdvisoryKeys,
}));
vi.mock("@/lib/leaderboard/aggregates", () => ({
  collectAffectedLeaderboardDates: mocks.collectAffectedLeaderboardDates,
  findExistingSessionStartDates: mocks.findExistingSessionStartDates,
  invalidateLeaderboardSnapshots: mocks.invalidateLeaderboardSnapshots,
  recomputeLeaderboardUserDays: mocks.recomputeLeaderboardUserDays,
}));

import {
  INGEST_MAX_SESSION_ACTIVE_SECONDS,
  INGEST_MAX_SESSION_DURATION_SECONDS,
  ingestRequestSchema,
} from "./contracts";
import { deleteUsageDeviceSnapshot, ingestUsagePayload } from "./ingest";
import { getLeaderboardEligibleSourceFilter } from "./sources";

function buildPayload(syncAchievements?: boolean) {
  return ingestRequestSchema.parse({
    schemaVersion: 2,
    device: {
      deviceId: "device-1234",
      hostname: "macbook-pro",
    },
    buckets: [],
    sessions: [],
    ...(syncAchievements === undefined ? {} : { syncAchievements }),
  });
}

function buildTransactionClient() {
  return {
    $executeRaw: vi.fn().mockResolvedValue(1),
    device: { upsert: vi.fn().mockResolvedValue({}) },
    usageApiKey: { update: vi.fn().mockResolvedValue({}) },
    usageBucket: { upsert: vi.fn().mockResolvedValue({}) },
    usageSession: { upsert: vi.fn().mockResolvedValue({}) },
  };
}

/**
 * Bound parameters across every `$executeRaw` call.
 *
 * Buckets and sessions are written as tagged-template statements now, so the
 * values that used to be asserted on a Prisma `upsert` argument live in the
 * statement's parameter list.
 */
function boundValues(executeRaw: ReturnType<typeof vi.fn>): unknown[] {
  return executeRaw.mock.calls.flatMap(([statement]) => statement.values);
}

describe("ingestUsagePayload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPricingCatalog.mockResolvedValue(null);
    mocks.collectAffectedLeaderboardDates.mockReturnValue([]);
    mocks.findExistingSessionStartDates.mockResolvedValue([]);
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(buildTransactionClient()),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("locks the user's usage before reading or writing any of it", async () => {
    const tx = buildTransactionClient();
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(tx),
    );

    await ingestUsagePayload({
      userId: "user-1",
      apiKeyId: "key-1",
      payload: buildPayload(false),
    });

    expect(mocks.lockAdvisoryKeys).toHaveBeenCalledWith(tx, 3, ["user-1"]);
    expect(mocks.lockAdvisoryKeys.mock.invocationCallOrder[0]).toBeLessThan(
      tx.device.upsert.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("locks the user's usage before deleting a device snapshot", async () => {
    const tx = {
      usageBucket: {
        findMany: vi.fn().mockResolvedValue([]),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      usageSession: {
        findMany: vi.fn().mockResolvedValue([]),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(tx),
    );

    await deleteUsageDeviceSnapshot({ userId: "user-1", deviceId: "dev-1" });

    expect(mocks.lockAdvisoryKeys).toHaveBeenCalledWith(tx, 3, ["user-1"]);
    expect(mocks.lockAdvisoryKeys.mock.invocationCallOrder[0]).toBeLessThan(
      tx.usageBucket.findMany.mock.invocationCallOrder[0] ?? 0,
    );
    const eligibleFilter = getLeaderboardEligibleSourceFilter();
    expect(eligibleFilter.in).not.toContain("muse");
    expect(tx.usageBucket.findMany).toHaveBeenCalledWith({
      where: {
        userId: "user-1",
        deviceId: "dev-1",
        source: eligibleFilter,
      },
      select: { bucketStart: true },
    });
    expect(tx.usageSession.findMany).toHaveBeenCalledWith({
      where: {
        userId: "user-1",
        deviceId: "dev-1",
        source: eligibleFilter,
      },
      select: { firstMessageAt: true },
    });
    // Deletion itself removes all sources (both eligible, muse, and custom) for the device.
    expect(tx.usageBucket.deleteMany).toHaveBeenCalledWith({
      where: { userId: "user-1", deviceId: "dev-1" },
    });
    expect(tx.usageSession.deleteMany).toHaveBeenCalledWith({
      where: { userId: "user-1", deviceId: "dev-1" },
    });
  });

  it("deletes muse-only device snapshots without recomputing leaderboards or aging snapshots", async () => {
    const tx = {
      usageBucket: {
        findMany: vi.fn().mockResolvedValue([]),
        deleteMany: vi.fn().mockResolvedValue({ count: 3 }),
      },
      usageSession: {
        findMany: vi.fn().mockResolvedValue([]),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(tx),
    );

    const result = await deleteUsageDeviceSnapshot({
      userId: "user-1",
      deviceId: "muse-device",
    });

    expect(result).toEqual({ deletedBuckets: 3, deletedSessions: 0 });
    expect(tx.usageBucket.findMany).toHaveBeenCalledWith({
      where: {
        userId: "user-1",
        deviceId: "muse-device",
        source: getLeaderboardEligibleSourceFilter(),
      },
      select: { bucketStart: true },
    });
    expect(mocks.recomputeLeaderboardUserDays).not.toHaveBeenCalled();
    expect(mocks.invalidateLeaderboardSnapshots).not.toHaveBeenCalled();
  });

  it("persists cache writes in buckets and derives session totals from model usage", async () => {
    const tx = buildTransactionClient();
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(tx),
    );
    const usage = {
      inputTokens: 100,
      outputTokens: 50,
      reasoningTokens: 0,
      cachedTokens: 200,
      cacheCreationTokens: 30,
    };
    const payload = ingestRequestSchema.parse({
      ...buildPayload(false),
      buckets: [
        {
          ...usage,
          source: "claude-code",
          model: "claude-sonnet-4",
          projectKey: "project",
          projectLabel: "Project",
          bucketStart: "2026-09-21T10:00:00.000Z",
          totalTokens: 350,
        },
      ],
      sessions: [
        {
          source: "claude-code",
          projectKey: "project",
          projectLabel: "Project",
          sessionHash: "session",
          firstMessageAt: "2026-09-21T10:00:00.000Z",
          lastMessageAt: "2026-09-21T10:01:00.000Z",
          durationSeconds: 60,
          activeSeconds: 30,
          messageCount: 2,
          userMessageCount: 1,
          modelUsages: [
            { model: "claude-sonnet-4", ...usage, totalTokens: 380 },
          ],
        },
      ],
    });
    await ingestUsagePayload({ userId: "user-1", payload });
    const values = boundValues(tx.$executeRaw);

    expect(values).toContain(BigInt(100));
    expect(values).toContain(BigInt(200));
    expect(values).toContain(BigInt(30));
    // Both rows total 380: the bucket re-derives it from the parts rather than
    // trusting the payload's 350, and the session sums modelUsages.
    expect(values.filter((value) => value === BigInt(380))).toHaveLength(2);
  });

  it("collapses duplicate buckets to the last one, as row-wise upserts did", async () => {
    const tx = buildTransactionClient();
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(tx),
    );
    const base = {
      source: "codex",
      model: "gpt-5.4",
      projectKey: "project-a",
      projectLabel: "Project A",
      bucketStart: "2026-04-01T12:00:00.000Z",
      outputTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 0,
    };
    const payload = ingestRequestSchema.parse({
      ...buildPayload(false),
      buckets: [
        { ...base, inputTokens: 11 },
        // Same conflict target, different value — Postgres would reject a
        // statement that tried to update this row twice.
        { ...base, inputTokens: 22 },
      ],
    });

    await ingestUsagePayload({ userId: "user-1", payload });
    const values = boundValues(tx.$executeRaw);

    expect(values).toContain(BigInt(22));
    expect(values).not.toContain(BigInt(11));
  });

  it.each([
    {
      name: "usage followed by metadata only",
      rows: [{ inputTokens: 11 }, {}],
      expectedTokens: 11,
    },
    {
      name: "metadata only followed by usage",
      rows: [{}, { inputTokens: 22 }],
      expectedTokens: 22,
    },
    {
      name: "the latest usage followed by metadata only",
      rows: [{ inputTokens: 11 }, { inputTokens: 22 }, {}],
      expectedTokens: 22,
    },
    {
      name: "metadata only duplicates",
      rows: [{}, {}],
      expectedTokens: null,
    },
  ])("keeps $name for duplicate sessions", async ({ rows, expectedTokens }) => {
    const tx = buildTransactionClient();
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(tx),
    );
    const base = {
      source: "codex",
      projectKey: "project-a",
      sessionHash: "duplicate-session",
      firstMessageAt: "2026-04-01T12:00:00.000Z",
      lastMessageAt: "2026-04-01T12:10:00.000Z",
      durationSeconds: 600,
      activeSeconds: 420,
      messageCount: 8,
      userMessageCount: 1,
    };
    const payload = ingestRequestSchema.parse({
      ...buildPayload(false),
      sessions: rows.map((row, index) => ({
        ...base,
        projectLabel: `Project ${index}`,
        messageCount: index + 1,
        ...row,
      })),
    });

    await ingestUsagePayload({ userId: "user-1", payload });

    expect(tx.$executeRaw).toHaveBeenCalledOnce();
    const [statement] = tx.$executeRaw.mock.calls[0];
    if (expectedTokens === null) {
      expect(statement.sql).not.toContain(
        '"totalTokens" = EXCLUDED."totalTokens"',
      );
    } else {
      expect(statement.sql).toContain('"totalTokens" = EXCLUDED."totalTokens"');
      expect(statement.values).toContain(BigInt(expectedTokens));
    }
    expect(statement.values).toContain(`Project ${rows.length - 1}`);
    expect(statement.values).toContain(rows.length);
    if (expectedTokens === 22 && rows.length === 3) {
      expect(statement.values).not.toContain(BigInt(11));
    }
  });

  it("keeps explicit cache-only session usage when model details are empty", async () => {
    const tx = buildTransactionClient();
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(tx),
    );
    const payload = ingestRequestSchema.parse({
      ...buildPayload(false),
      sessions: [
        {
          source: "claude-code",
          projectKey: "project",
          projectLabel: "Project",
          sessionHash: "cache-only",
          firstMessageAt: "2026-09-21T10:00:00.000Z",
          lastMessageAt: "2026-09-21T10:00:00.000Z",
          durationSeconds: 0,
          activeSeconds: 0,
          messageCount: 1,
          userMessageCount: 0,
          cacheCreationTokens: 30,
          modelUsages: [],
        },
      ],
    });
    await ingestUsagePayload({ userId: "user-1", payload });
    const values = boundValues(tx.$executeRaw);

    // Cache-creation tokens alone still count toward the session total.
    expect(values.filter((value) => value === BigInt(30))).toHaveLength(2);
  });

  it("estimates session cost from primaryModel when explicit usage arrives without modelUsages", async () => {
    const tx = buildTransactionClient();
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(tx),
    );
    mocks.getPricingCatalog.mockResolvedValue(
      new Map([
        [
          "stepfun-ai",
          {
            id: "stepfun-ai",
            name: "StepFun (Global)",
            modelsByLower: new Map([
              [
                "step-5",
                {
                  id: "step-5",
                  name: "Step 5",
                  cost: { input: 1, output: 2.7, cache_read: 0.1 },
                },
              ],
            ]),
          },
        ],
      ]),
    );
    const payload = ingestRequestSchema.parse({
      ...buildPayload(false),
      sessions: [
        {
          source: "zcode",
          projectKey: "project",
          projectLabel: "Project",
          sessionHash: "explicit-primary-model",
          firstMessageAt: "2026-12-02T04:07:00.000Z",
          lastMessageAt: "2026-12-02T04:09:00.000Z",
          durationSeconds: 120,
          activeSeconds: 60,
          messageCount: 15,
          userMessageCount: 5,
          inputTokens: 1_000_000,
          outputTokens: 1_000_000,
          reasoningTokens: 0,
          cachedTokens: 1_000_000,
          cacheCreationTokens: 0,
          primaryModel: "step-5",
        },
      ],
    });

    await ingestUsagePayload({ userId: "user-1", payload });
    const values = boundValues(tx.$executeRaw);
    const modelIndex = values.indexOf("step-5");

    expect(modelIndex).toBeGreaterThan(-1);
    expect(values[modelIndex + 1]).toBeCloseTo(3.8, 10);
  });

  it("bounds the write transaction with TRANSACTION_TIMEOUT", async () => {
    await ingestUsagePayload({ userId: "user-1", payload: buildPayload() });
    vi.stubEnv("TRANSACTION_TIMEOUT", "20000");
    await ingestUsagePayload({ userId: "user-1", payload: buildPayload() });

    expect(
      mocks.prisma.$transaction.mock.calls.map(([, options]) => options),
    ).toEqual([{ timeout: 5_000 }, { timeout: 20_000 }]);
  });

  it("returns once the batch commits, leaving achievements to the route", async () => {
    await expect(
      ingestUsagePayload({ userId: "user-1", payload: buildPayload(true) }),
    ).resolves.toEqual({
      ok: true,
      bucketCount: 0,
      sessionCount: 0,
      deviceId: "device-1234",
    });
    expect(mocks.prisma.$transaction).toHaveBeenCalledOnce();
  });

  it("writes bounded batches and refreshes affected leaderboard days", async () => {
    const tx = buildTransactionClient();
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(tx),
    );
    mocks.collectAffectedLeaderboardDates.mockReturnValue([
      new Date("2026-04-01T00:00:00.000Z"),
    ]);
    const bucket = {
      source: "codex",
      model: "gpt-5.4",
      projectKey: "project-a",
      projectLabel: "Project A",
      bucketStart: "2026-04-01T12:00:00.000Z",
      inputTokens: 100,
      outputTokens: 50,
      reasoningTokens: 25,
      cachedTokens: 10,
      cacheCreationTokens: 0,
      totalTokens: 185,
    };
    const payload = ingestRequestSchema.parse({
      schemaVersion: 2,
      device: {
        deviceId: "device-1234",
        hostname: "macbook-pro",
      },
      buckets: Array.from({ length: 25 }, () => bucket),
      sessions: [
        {
          source: "codex",
          projectKey: "project-a",
          projectLabel: "Project A",
          sessionHash: "session-hash",
          firstMessageAt: "2026-04-01T12:00:00.000Z",
          lastMessageAt: "2026-04-01T12:10:00.000Z",
          durationSeconds: 600,
          activeSeconds: 420,
          messageCount: 8,
          userMessageCount: 3,
          primaryModel: "gpt-5.4",
          modelUsages: [
            {
              model: "gpt-5.4",
              inputTokens: 100,
              outputTokens: 50,
              reasoningTokens: 25,
              cachedTokens: 10,
              cacheCreationTokens: 0,
              totalTokens: 185,
            },
          ],
        },
      ],
      syncAchievements: false,
    });

    const result = await ingestUsagePayload({
      userId: "user-1",
      apiKeyId: "key-1",
      payload,
    });

    expect(tx.usageApiKey.update).toHaveBeenCalledOnce();
    // The 25 buckets share one conflict key and collapse into a single row, and
    // both tables are written with one statement each rather than per row.
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    expect(mocks.recomputeLeaderboardUserDays).toHaveBeenCalledOnce();
    expect(mocks.invalidateLeaderboardSnapshots).toHaveBeenCalledOnce();
    expect(result).toEqual({
      ok: true,
      bucketCount: 25,
      sessionCount: 1,
      deviceId: "device-1234",
    });
  });

  it("unconditionally recomputes session totalTokens from component fields", async () => {
    const tx = buildTransactionClient();
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(tx),
    );
    const payload = ingestRequestSchema.parse({
      ...buildPayload(false),
      sessions: [
        {
          source: "codex",
          projectKey: "project",
          projectLabel: "Project",
          sessionHash: "mismatched-total",
          firstMessageAt: "2026-09-21T10:00:00.000Z",
          lastMessageAt: "2026-09-21T10:05:00.000Z",
          durationSeconds: 300,
          activeSeconds: 120,
          messageCount: 4,
          userMessageCount: 2,
          inputTokens: 100,
          outputTokens: 50,
          reasoningTokens: 10,
          cachedTokens: 20,
          cacheCreationTokens: 5,
          totalTokens: 999_999,
          primaryModel: "gpt-5.4",
        },
      ],
    });

    await ingestUsagePayload({ userId: "user-1", payload });
    const values = boundValues(tx.$executeRaw);

    expect(values).toContain(BigInt(185));
    expect(values).not.toContain(BigInt(999_999));
  });

  it("clamps multi-year session duration and active seconds to server ceilings without failing the batch", async () => {
    const tx = buildTransactionClient();
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(tx),
    );
    const payload = ingestRequestSchema.parse({
      ...buildPayload(false),
      sessions: [
        {
          source: "qwenpaw",
          projectKey: "project",
          projectLabel: "Project",
          sessionHash: "multi-year-session",
          firstMessageAt: "2020-01-01T00:00:00.000Z",
          lastMessageAt: "2026-01-01T00:00:00.000Z",
          durationSeconds: 2_000_000_000,
          activeSeconds: 2_000_000_000,
          messageCount: 10,
          userMessageCount: 5,
        },
      ],
    });

    await ingestUsagePayload({ userId: "user-1", payload });
    const values = boundValues(tx.$executeRaw);

    expect(values).toContain(INGEST_MAX_SESSION_DURATION_SECONDS);
    expect(values).toContain(INGEST_MAX_SESSION_ACTIVE_SECONDS);
    expect(values).not.toContain(2_000_000_000);
  });

  it("persists non-official custom sources for personal usage without updating leaderboards", async () => {
    const tx = buildTransactionClient();
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(tx),
    );
    const payload = ingestRequestSchema.parse({
      ...buildPayload(false),
      buckets: [
        {
          source: "my-custom-script",
          model: "gpt-5.4",
          projectKey: "proj-custom",
          projectLabel: "Custom Project",
          bucketStart: "2026-12-03T02:00:00.000Z",
          inputTokens: 10_000,
          outputTokens: 5_000,
          reasoningTokens: 0,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          totalTokens: 15_000,
        },
      ],
      sessions: [
        {
          source: "my-custom-script",
          projectKey: "proj-custom",
          projectLabel: "Custom Project",
          sessionHash: "custom-session-1",
          firstMessageAt: "2026-12-03T02:05:00.000Z",
          lastMessageAt: "2026-12-03T02:10:00.000Z",
          durationSeconds: 300,
          activeSeconds: 120,
          messageCount: 6,
          userMessageCount: 2,
          inputTokens: 10_000,
          outputTokens: 5_000,
          primaryModel: "gpt-5.4",
        },
      ],
    });

    const result = await ingestUsagePayload({
      userId: "user-1",
      apiKeyId: "key-1",
      payload,
    });

    // Both bucket and session are persisted for the user's personal /usage view.
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    const values = boundValues(tx.$executeRaw);
    expect(values).toContain("my-custom-script");
    expect(values).toContain("custom-session-1");
    expect(result).toEqual({
      ok: true,
      bucketCount: 1,
      sessionCount: 1,
      deviceId: "device-1234",
    });

    // Non-official sources do not trigger leaderboard recomputation or snapshot aging.
    expect(mocks.findExistingSessionStartDates).toHaveBeenCalledWith(tx, {
      userId: "user-1",
      deviceId: "device-1234",
      sessions: [],
    });
    expect(mocks.collectAffectedLeaderboardDates).toHaveBeenCalledWith({
      bucketStarts: [],
      sessionStarts: [],
      existingSessionStarts: [],
    });
    expect(mocks.recomputeLeaderboardUserDays).not.toHaveBeenCalled();
    expect(mocks.invalidateLeaderboardSnapshots).not.toHaveBeenCalled();
  });

  it("persists muse buckets while ignoring incoming muse sessions", async () => {
    const tx = buildTransactionClient();
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(tx),
    );
    const payload = ingestRequestSchema.parse({
      ...buildPayload(false),
      buckets: [
        {
          source: "muse",
          model: "muse-spark",
          projectKey: "muse",
          projectLabel: "Muse",
          bucketStart: "2026-12-03T02:00:00.000Z",
          inputTokens: 1000,
          outputTokens: 200,
          reasoningTokens: 0,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          totalTokens: 1200,
        },
      ],
      sessions: [
        {
          source: "muse",
          projectKey: "muse",
          projectLabel: "Muse",
          sessionHash: "muse-session-1",
          firstMessageAt: "2026-12-03T02:01:00.000Z",
          lastMessageAt: "2026-12-03T02:02:00.000Z",
          durationSeconds: 60,
          activeSeconds: 0,
          messageCount: 3,
          userMessageCount: 0,
          primaryModel: "muse-spark",
          totalTokens: 1200,
        },
        {
          source: "codex",
          projectKey: "proj-a",
          projectLabel: "Project A",
          sessionHash: "codex-session-1",
          firstMessageAt: "2026-12-03T02:05:00.000Z",
          lastMessageAt: "2026-12-03T02:10:00.000Z",
          durationSeconds: 300,
          activeSeconds: 120,
          messageCount: 6,
          userMessageCount: 2,
          primaryModel: "gpt-5.4",
          totalTokens: 500,
        },
      ],
    });

    const result = await ingestUsagePayload({
      userId: "user-1",
      apiKeyId: "key-1",
      payload,
    });

    expect(mocks.findExistingSessionStartDates).toHaveBeenCalledWith(tx, {
      userId: "user-1",
      deviceId: "device-1234",
      sessions: [{ source: "codex", sessionHash: "codex-session-1" }],
    });
    expect(mocks.collectAffectedLeaderboardDates).toHaveBeenCalledWith({
      bucketStarts: [],
      sessionStarts: ["2026-12-03T02:05:00.000Z"],
      existingSessionStarts: [],
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    const values = boundValues(tx.$executeRaw);
    expect(values).toContain("muse-spark");
    expect(values).toContain("codex-session-1");
    expect(values).not.toContain("muse-session-1");
    expect(result).toEqual({
      ok: true,
      bucketCount: 1,
      sessionCount: 1,
      deviceId: "device-1234",
    });
  });

  it("persists muse-only buckets for personal usage without updating leaderboards", async () => {
    const tx = buildTransactionClient();
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(tx),
    );
    const payload = ingestRequestSchema.parse({
      ...buildPayload(false),
      buckets: [
        {
          source: "muse",
          model: "muse-spark",
          projectKey: "muse",
          projectLabel: "Muse",
          bucketStart: "2026-12-03T02:00:00.000Z",
          inputTokens: 10_000,
          outputTokens: 2_000,
          reasoningTokens: 0,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          totalTokens: 12_000,
        },
      ],
      sessions: [
        {
          source: "muse",
          projectKey: "muse",
          projectLabel: "Muse",
          sessionHash: "muse-session-only",
          firstMessageAt: "2026-12-03T02:01:00.000Z",
          lastMessageAt: "2026-12-03T02:02:00.000Z",
          durationSeconds: 60,
          activeSeconds: 0,
          messageCount: 3,
          userMessageCount: 0,
          primaryModel: "muse-spark",
          totalTokens: 12_000,
        },
      ],
    });

    const result = await ingestUsagePayload({
      userId: "user-1",
      apiKeyId: "key-1",
      payload,
    });

    // Bucket is persisted for personal /usage; muse session is dropped.
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const values = boundValues(tx.$executeRaw);
    expect(values).toContain("muse");
    expect(values).toContain("muse-spark");
    expect(values).not.toContain("muse-session-only");
    expect(result).toEqual({
      ok: true,
      bucketCount: 1,
      sessionCount: 0,
      deviceId: "device-1234",
    });

    // Muse-only uploads never touch LeaderboardUserDay or age LeaderboardSnapshots.
    expect(mocks.findExistingSessionStartDates).toHaveBeenCalledWith(tx, {
      userId: "user-1",
      deviceId: "device-1234",
      sessions: [],
    });
    expect(mocks.collectAffectedLeaderboardDates).toHaveBeenCalledWith({
      bucketStarts: [],
      sessionStarts: [],
      existingSessionStarts: [],
    });
    expect(mocks.recomputeLeaderboardUserDays).not.toHaveBeenCalled();
    expect(mocks.invalidateLeaderboardSnapshots).not.toHaveBeenCalled();
  });
});
