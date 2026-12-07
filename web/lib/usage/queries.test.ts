import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  usageBucketFindMany: vi.fn(),
  usageBucketGroupBy: vi.fn(),
  usageBucketFindFirst: vi.fn(),
  usageSessionFindMany: vi.fn(),
  usageSessionGroupBy: vi.fn(),
  usageSessionFindFirst: vi.fn(),
  deviceFindMany: vi.fn(),
  deviceFindFirst: vi.fn(),
  usageApiKeyFindMany: vi.fn(),
  getPricingCatalog: vi.fn(),
  resolveOfficialPricingMatch: vi.fn(),
  resolveOfficialPricingProvider: vi.fn(),
  estimateCostUsd: vi.fn(),
  tokenCountToNumber: vi.fn((v: number | bigint | null | undefined) =>
    typeof v === "number" ? v : 0,
  ),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    usageBucket: {
      findMany: mocks.usageBucketFindMany,
      groupBy: mocks.usageBucketGroupBy,
      findFirst: mocks.usageBucketFindFirst,
    },
    usageSession: {
      findMany: mocks.usageSessionFindMany,
      groupBy: mocks.usageSessionGroupBy,
      findFirst: mocks.usageSessionFindFirst,
    },
    device: {
      findMany: mocks.deviceFindMany,
      findFirst: mocks.deviceFindFirst,
    },
    usageApiKey: {
      findMany: mocks.usageApiKeyFindMany,
    },
  },
}));

vi.mock("@/lib/pricing/catalog", () => ({
  getPricingCatalog: mocks.getPricingCatalog,
}));

vi.mock("@/lib/pricing/resolve", () => ({
  resolveOfficialPricingMatch: mocks.resolveOfficialPricingMatch,
  resolveOfficialPricingProvider: mocks.resolveOfficialPricingProvider,
  estimateCostUsd: mocks.estimateCostUsd,
}));

vi.mock("@/lib/token-counts", () => ({
  tokenCountToNumber: mocks.tokenCountToNumber,
}));

import {
  getActivityTrend,
  getBreakdowns,
  getFilterOptions,
  getHourlyActivityHeatmap,
  getLastSyncedAt,
  getOverviewMetrics,
  getPricingSummaryAndRows,
  getSessionRows,
  getTokenTrend,
  getUsageDashboardSnapshot,
  loadUsagePages,
} from "./queries";

const range = {
  from: new Date("2026-03-19T00:00:00.000Z"),
  to: new Date("2026-03-25T23:59:59.999Z"),
  granularity: "day" as const,
  preset: "7d" as const,
  timezone: "UTC",
};

describe("loadUsagePages read limit", () => {
  function fetchRows(total: number) {
    return async (cursor?: string) => {
      const start = cursor ? Number(cursor.slice(4)) + 1 : 0;
      return Array.from(
        { length: Math.min(1_000, total - start) },
        (_, offset) => ({ id: `row-${start + offset}` }),
      );
    };
  }

  it("reports an overflow only when there are records beyond the cap", async () => {
    const onTruncated = vi.fn();
    const exact = await loadUsagePages(fetchRows(200_000), onTruncated);
    expect(exact).toHaveLength(200_000);
    expect(onTruncated).not.toHaveBeenCalled();

    const partial = await loadUsagePages(fetchRows(200_001), onTruncated);
    expect(partial).toHaveLength(200_000);
    expect(onTruncated).toHaveBeenCalledOnce();
  });

  it("rejects an overflow when a caller cannot show a partial-data warning", async () => {
    await expect(loadUsagePages(fetchRows(200_001))).rejects.toThrow(
      "exceeds the 200000-row read limit",
    );
  });
});

describe("complete usage pagination", () => {
  it("paginates beyond 10,000 buckets and 5,000 sessions using composite (timestamp, id) keysets", async () => {
    vi.clearAllMocks();
    mocks.tokenCountToNumber.mockImplementation((value) => Number(value ?? 0));
    const buckets = Array.from({ length: 10_001 }, (_, index) => ({
      id: `bucket-${String(index).padStart(6, "0")}`,
      deviceId: "device",
      source: "claude-code",
      model: "claude-sonnet-4",
      projectKey: "project",
      projectLabel: "Project",
      bucketStart: new Date(
        range.from.getTime() + Math.floor(index / 2500) * 30 * 60 * 1000,
      ),
      inputTokens: 1,
      outputTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 2,
      cacheCreationTokens: 3,
      totalTokens: 6,
    }));
    const sessions = Array.from({ length: 5_001 }, (_, index) => ({
      id: `session-${String(index).padStart(6, "0")}`,
      firstMessageAt: new Date(
        range.from.getTime() + Math.floor(index / 1500) * 60 * 1000,
      ),
      activeSeconds: 1,
      durationSeconds: 2,
      messageCount: 2,
      userMessageCount: 1,
    }));
    function page<T extends { id: string }>(
      rows: T[],
      args: {
        take: number;
        where: {
          OR?: Array<Record<string, unknown>>;
          [key: string]: unknown;
        };
      },
      dateField: keyof T & string,
    ) {
      const dateFilter = args.where[dateField] as { gte: Date; lte: Date };
      if (dateFilter.lte.getTime() < range.from.getTime()) return [];
      const orClauses = args.where.OR;
      const filtered = rows.filter((row) => {
        const ts = (row[dateField] as Date).getTime();
        if (ts < dateFilter.gte.getTime() || ts > dateFilter.lte.getTime()) {
          return false;
        }
        if (!orClauses) return true;
        const gtClause = orClauses[0]?.[dateField] as { gt: Date };
        const eqClause = orClauses[1] as Record<string, unknown>;
        const cursorTs = (eqClause[dateField] as Date).getTime();
        const cursorId = (eqClause.id as { gt: string }).gt;
        return (
          ts > gtClause.gt.getTime() || (ts === cursorTs && row.id > cursorId)
        );
      });
      return filtered.slice(0, args.take);
    }
    mocks.usageBucketFindMany.mockImplementation((args) =>
      Promise.resolve(page(buckets, args, "bucketStart")),
    );
    mocks.usageSessionFindMany.mockImplementation((args) =>
      Promise.resolve(page(sessions, args, "firstMessageAt")),
    );
    const overview = await getOverviewMetrics({
      userId: "user",
      range,
      filters: {},
    });
    expect(overview.totalTokens.current).toBe(60_006);
    expect(overview.cacheCreationTokens.current).toBe(30_003);
    expect(overview.sessions.current).toBe(5_001);
    expect(overview.totalTokens.previous).toBe(0);
    expect(mocks.usageBucketFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ bucketStart: "asc" }, { id: "asc" }],
        where: expect.objectContaining({
          OR: [
            { bucketStart: { gt: buckets[9_999].bucketStart } },
            {
              bucketStart: buckets[9_999].bucketStart,
              id: { gt: "bucket-009999" },
            },
          ],
        }),
      }),
    );
  });
});

describe("getBreakdowns", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.usageBucketFindMany.mockResolvedValue([]);
    mocks.usageBucketGroupBy.mockResolvedValue([]);
    mocks.usageSessionFindMany.mockResolvedValue([]);
    mocks.usageSessionGroupBy.mockResolvedValue([]);
    mocks.deviceFindMany.mockResolvedValue([]);
    mocks.usageApiKeyFindMany.mockResolvedValue([]);
    mocks.getPricingCatalog.mockResolvedValue(null);
    mocks.resolveOfficialPricingMatch.mockReturnValue(null);
    mocks.estimateCostUsd.mockReturnValue(null);
  });

  it("disambiguates duplicate device hostnames in the device breakdown", async () => {
    mocks.deviceFindMany.mockResolvedValue([
      {
        deviceId: "11111111-alpha",
        hostname: "Huawei-Matebook-Pro",
      },
      {
        deviceId: "22222222-beta",
        hostname: "Huawei-Matebook-Pro",
      },
    ]);
    mocks.usageBucketFindMany.mockResolvedValue([
      {
        deviceId: "11111111-alpha",
        source: "codex",
        model: "gpt-5.4",
        projectKey: "project-a",
        projectLabel: "project-a",
        totalTokens: 400,
        inputTokens: 120,
        outputTokens: 200,
        reasoningTokens: 40,
        cachedTokens: 40,
        cacheCreationTokens: 0,
      },
      {
        deviceId: "22222222-beta",
        source: "codex",
        model: "gpt-5.4",
        projectKey: "project-b",
        projectLabel: "project-b",
        totalTokens: 300,
        inputTokens: 100,
        outputTokens: 150,
        reasoningTokens: 30,
        cachedTokens: 50,
        cacheCreationTokens: 0,
      },
    ]);

    const breakdowns = await getBreakdowns({
      userId: "user_123",
      range,
      filters: {},
    });

    expect(breakdowns.devices).toHaveLength(2);
    expect(breakdowns.devices.map((row) => row.name)).toEqual([
      "Huawei-Matebook-Pro · 11111111",
      "Huawei-Matebook-Pro · 22222222",
    ]);
  });
});

describe("getFilterOptions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.usageBucketFindMany.mockResolvedValue([]);
    mocks.usageBucketGroupBy.mockResolvedValue([]);
    mocks.usageSessionFindMany.mockResolvedValue([]);
    mocks.usageSessionGroupBy.mockResolvedValue([]);
    mocks.deviceFindMany.mockResolvedValue([]);
    mocks.usageApiKeyFindMany.mockResolvedValue([]);
    mocks.getPricingCatalog.mockResolvedValue(null);
    mocks.resolveOfficialPricingMatch.mockReturnValue(null);
    mocks.estimateCostUsd.mockReturnValue(null);
  });

  it("disambiguates duplicate device hostnames in filter options", async () => {
    mocks.usageBucketGroupBy.mockImplementation(({ by }: { by: string[] }) => {
      if (by[0] === "source") return Promise.resolve([{ source: "codex" }]);
      if (by[0] === "model") return Promise.resolve([{ model: "gpt-5.4" }]);
      return Promise.resolve([
        { projectKey: "project-a", projectLabel: "Project A" },
      ]);
    });
    mocks.deviceFindMany.mockResolvedValue([
      {
        deviceId: "11111111-alpha",
        hostname: "Huawei-Matebook-Pro",
      },
      {
        deviceId: "22222222-beta",
        hostname: "Huawei-Matebook-Pro",
      },
    ]);

    const options = await getFilterOptions("user_123");

    expect(options.devices).toEqual([
      {
        value: "11111111-alpha",
        label: "Huawei-Matebook-Pro · 11111111",
      },
      {
        value: "22222222-beta",
        label: "Huawei-Matebook-Pro · 22222222",
      },
    ]);
    expect(options.sources).toEqual([{ value: "codex", label: "codex" }]);
    expect(options.models).toEqual([{ value: "gpt-5.4", label: "gpt-5.4" }]);
    expect(options.projects).toEqual([
      { value: "project-a", label: "Project A" },
    ]);
    expect(options.hasAnyApiKey).toBe(false);
    expect(mocks.usageBucketGroupBy).toHaveBeenCalledTimes(3);
    expect(mocks.usageSessionGroupBy).toHaveBeenCalledTimes(3);
  });

  it("scopes filter options to the given range and sorts by token volume", async () => {
    mocks.usageApiKeyFindMany.mockResolvedValue([
      { id: "key-1", name: "Laptop", status: "active" },
      { id: "key-2", name: "Unused", status: "active" },
    ]);
    mocks.deviceFindMany.mockResolvedValue([
      { deviceId: "dev-1", hostname: "Mac" },
      { deviceId: "dev-2", hostname: "OldBox" },
    ]);
    mocks.usageBucketGroupBy.mockImplementation(({ by }: { by: string[] }) => {
      if (by[0] === "source") {
        return Promise.resolve([
          { source: "codex", _sum: { totalTokens: 100 } },
          { source: "claude-code", _sum: { totalTokens: 500 } },
        ]);
      }
      if (by[0] === "model") {
        return Promise.resolve([
          { model: "gpt-5.4", _sum: { totalTokens: 50 } },
          { model: "claude-sonnet-4", _sum: { totalTokens: 300 } },
        ]);
      }
      if (by[0] === "projectKey") {
        return Promise.resolve([
          {
            projectKey: "p1",
            projectLabel: "Alpha",
            _sum: { totalTokens: 20 },
          },
          {
            projectKey: "p2",
            projectLabel: "Beta",
            _sum: { totalTokens: 200 },
          },
        ]);
      }
      if (by[0] === "deviceId") {
        return Promise.resolve([
          { deviceId: "dev-1", _sum: { totalTokens: 400 } },
        ]);
      }
      return Promise.resolve([
        { apiKeyId: "key-1", _sum: { totalTokens: 400 } },
      ]);
    });

    const options = await getFilterOptions("user_123", {
      range: { from: range.from, to: range.to },
      selectedFilters: { deviceId: ["dev-2"] },
    });

    expect(mocks.usageBucketGroupBy).toHaveBeenCalledTimes(5);
    expect(mocks.usageSessionGroupBy).toHaveBeenCalledTimes(5);
    expect(options.hasAnyApiKey).toBe(true);
    expect(options.apiKeys).toEqual([
      { id: "key-1", name: "Laptop", status: "active" },
    ]);
    expect(options.devices).toEqual([
      { value: "dev-1", label: "Mac" },
      { value: "dev-2", label: "OldBox" },
    ]);
    expect(options.sources.map((item) => item.value)).toEqual([
      "claude-code",
      "codex",
    ]);
    expect(options.models.map((item) => item.value)).toEqual([
      "claude-sonnet-4",
      "gpt-5.4",
    ]);
    expect(options.projects.map((item) => item.value)).toEqual(["p2", "p1"]);
  });

  it("includes session-only dimensions and selects projectLabel deterministically", async () => {
    mocks.usageApiKeyFindMany.mockResolvedValue([
      { id: "key-bucket", name: "BucketKey", status: "active" },
      { id: "key-session", name: "SessionOnlyKey", status: "active" },
    ]);
    mocks.deviceFindMany.mockResolvedValue([
      { deviceId: "dev-bucket", hostname: "BucketHost" },
      { deviceId: "dev-session", hostname: "SessionOnlyHost" },
    ]);
    mocks.usageBucketGroupBy.mockImplementation(({ by }: { by: string[] }) => {
      if (by[0] === "projectKey") {
        // Higher-token label arrives BEFORE lower-token label to verify order-independence.
        return Promise.resolve([
          {
            projectKey: "proj-shared",
            projectLabel: "Canonical Label",
            _sum: { totalTokens: 500 },
          },
          {
            projectKey: "proj-shared",
            projectLabel: "Stale Label",
            _sum: { totalTokens: 10 },
          },
        ]);
      }
      if (by[0] === "deviceId") {
        return Promise.resolve([
          { deviceId: "dev-bucket", _sum: { totalTokens: 500 } },
        ]);
      }
      if (by[0] === "apiKeyId") {
        return Promise.resolve([
          { apiKeyId: "key-bucket", _sum: { totalTokens: 500 } },
        ]);
      }
      return Promise.resolve([]);
    });
    mocks.usageSessionGroupBy.mockImplementation(({ by }: { by: string[] }) => {
      if (by[0] === "source") {
        return Promise.resolve([
          { source: "qoder-cn", _sum: { totalTokens: 0 } },
        ]);
      }
      if (by[0] === "primaryModel") {
        return Promise.resolve([
          { primaryModel: "session-model", _sum: { totalTokens: 0 } },
        ]);
      }
      if (by[0] === "projectKey") {
        return Promise.resolve([
          {
            projectKey: "proj-session",
            projectLabel: "Session Project",
            _sum: { totalTokens: 0 },
          },
        ]);
      }
      if (by[0] === "deviceId") {
        return Promise.resolve([
          { deviceId: "dev-session", _sum: { totalTokens: 0 } },
        ]);
      }
      return Promise.resolve([
        { apiKeyId: "key-session", _sum: { totalTokens: 0 } },
      ]);
    });

    const options = await getFilterOptions("user_123", {
      range: { from: range.from, to: range.to },
    });

    expect(options.sources).toEqual([{ value: "qoder-cn", label: "qoder-cn" }]);
    expect(options.models).toEqual([
      { value: "session-model", label: "session-model" },
    ]);
    expect(options.devices.map((d) => d.value)).toEqual([
      "dev-bucket",
      "dev-session",
    ]);
    expect(options.apiKeys.map((k) => k.id)).toEqual([
      "key-bucket",
      "key-session",
    ]);
    expect(options.projects).toEqual([
      { value: "proj-shared", label: "Canonical Label" },
      { value: "proj-session", label: "Session Project" },
    ]);
  });
});

describe("getSessionRows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.usageBucketFindMany.mockResolvedValue([]);
    mocks.usageSessionFindMany.mockResolvedValue([]);
    mocks.deviceFindMany.mockResolvedValue([]);
    mocks.usageApiKeyFindMany.mockResolvedValue([]);
    mocks.getPricingCatalog.mockResolvedValue(null);
    mocks.resolveOfficialPricingMatch.mockReturnValue(null);
    mocks.estimateCostUsd.mockReturnValue(null);
  });

  it("returns sessions with disambiguated device labels and estimated cost", async () => {
    mocks.deviceFindMany.mockResolvedValue([
      {
        deviceId: "11111111-alpha",
        hostname: "Huawei-Matebook-Pro",
      },
      {
        deviceId: "22222222-beta",
        hostname: "Huawei-Matebook-Pro",
      },
    ]);
    mocks.usageSessionFindMany.mockResolvedValue([
      {
        id: "session_2",
        sessionHash: "hash_2",
        source: "codex",
        projectKey: "project-b",
        projectLabel: "project-b",
        deviceId: "22222222-beta",
        firstMessageAt: new Date("2026-03-25T12:00:00.000Z"),
        lastMessageAt: new Date("2026-03-25T12:20:00.000Z"),
        durationSeconds: 1200,
        activeSeconds: 900,
        inputTokens: 1000,
        outputTokens: 500,
        reasoningTokens: 200,
        cachedTokens: 100,
        cacheCreationTokens: 0,
        totalTokens: 1800,
        primaryModel: "claude-sonnet-4-20250514",
        estimatedCostUsd: 0.012,
        messageCount: 10,
        userMessageCount: 4,
      },
    ]);

    const sessions = await getSessionRows({
      userId: "user_123",
      range,
      filters: {},
    });

    expect(mocks.usageSessionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 50 }),
    );

    expect(mocks.getPricingCatalog).not.toHaveBeenCalled();

    expect(sessions).toEqual([
      {
        id: "session_2",
        sessionHash: "hash_2",
        source: "codex",
        projectKey: "project-b",
        projectLabel: "project-b",
        deviceId: "22222222-beta",
        deviceLabel: "Huawei-Matebook-Pro · 22222222",
        firstMessageAt: "2026-03-25T12:00:00.000Z",
        lastMessageAt: "2026-03-25T12:20:00.000Z",
        durationSeconds: 1200,
        activeSeconds: 900,
        messageCount: 10,
        userMessageCount: 4,
        estimatedCostUsd: 0.012,
        totalTokens: 1800,
        inputTokens: 1000,
        outputTokens: 500,
        reasoningTokens: 200,
        cachedTokens: 100,
        cacheCreationTokens: 0,
        primaryModel: "claude-sonnet-4-20250514",
      },
    ]);
  });

  it("estimates missing session costs from the current pricing catalog using primaryModel", async () => {
    const catalog = new Map();
    mocks.getPricingCatalog.mockResolvedValue(catalog);
    mocks.resolveOfficialPricingMatch.mockImplementation((_cat, model) =>
      model === "step-5"
        ? {
            providerId: "stepfun-ai",
            providerName: "StepFun (Global)",
            modelId: "step-5",
            modelName: "Step 5",
            cost: { input: 1, output: 2.7, cache_read: 0.1 },
          }
        : null,
    );
    mocks.estimateCostUsd.mockImplementation((_usage, cost) =>
      cost
        ? {
            totalUsd: 0.1155,
            inputUsd: 0.062844,
            outputUsd: 0.0133812,
            reasoningUsd: 0.0142533,
            cacheUsd: 0.0250368,
            cacheCreationUsd: 0,
          }
        : null,
    );
    mocks.usageSessionFindMany.mockResolvedValue([
      {
        id: "session_step5",
        sessionHash: "hash_step5",
        source: "zcode",
        projectKey: "project-a",
        projectLabel: "Project 2e237f",
        deviceId: "dev_1",
        firstMessageAt: new Date("2026-12-02T04:07:00.000Z"),
        lastMessageAt: new Date("2026-12-02T04:09:00.000Z"),
        durationSeconds: 120,
        activeSeconds: 60,
        inputTokens: 62844,
        outputTokens: 4956,
        reasoningTokens: 5279,
        cachedTokens: 250368,
        cacheCreationTokens: 0,
        totalTokens: 323447,
        primaryModel: "step-5",
        estimatedCostUsd: null,
        messageCount: 15,
        userMessageCount: 5,
      },
      {
        id: "session_empty",
        sessionHash: "hash_empty",
        source: "zcode",
        projectKey: "project-a",
        projectLabel: "Project 2e237f",
        deviceId: "dev_1",
        firstMessageAt: new Date("2026-12-02T04:00:00.000Z"),
        lastMessageAt: new Date("2026-12-02T04:01:00.000Z"),
        durationSeconds: 60,
        activeSeconds: 0,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 0,
        primaryModel: "step-5",
        estimatedCostUsd: null,
        messageCount: 1,
        userMessageCount: 1,
      },
      {
        id: "session_unmatched",
        sessionHash: "hash_unmatched",
        source: "zcode",
        projectKey: "project-a",
        projectLabel: "Project 2e237f",
        deviceId: "dev_1",
        firstMessageAt: new Date("2026-12-02T03:00:00.000Z"),
        lastMessageAt: new Date("2026-12-02T03:01:00.000Z"),
        durationSeconds: 60,
        activeSeconds: 10,
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 150,
        primaryModel: "unknown-model",
        estimatedCostUsd: null,
        messageCount: 2,
        userMessageCount: 1,
      },
    ]);

    const sessions = await getSessionRows({
      userId: "user_123",
      range,
      filters: {},
    });

    expect(mocks.getPricingCatalog).toHaveBeenCalledOnce();
    expect(mocks.resolveOfficialPricingMatch).toHaveBeenCalledWith(
      catalog,
      "step-5",
    );
    expect(mocks.estimateCostUsd).toHaveBeenCalledWith(
      {
        inputTokens: 62844,
        outputTokens: 4956,
        reasoningTokens: 5279,
        cachedTokens: 250368,
        cacheCreationTokens: 0,
      },
      { input: 1, output: 2.7, cache_read: 0.1 },
    );
    expect(sessions.map((row) => [row.id, row.estimatedCostUsd])).toEqual([
      ["session_step5", 0.1155],
      ["session_empty", null],
      ["session_unmatched", null],
    ]);
  });

  it("filters sessions by primaryModel when model filters are provided", async () => {
    await getSessionRows({
      userId: "user_123",
      range,
      filters: { model: ["step-5"] },
    });

    expect(mocks.usageSessionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          primaryModel: "step-5",
          totalTokens: { gt: 0 },
        }),
      }),
    );

    mocks.usageSessionFindMany.mockClear();

    await getSessionRows({
      userId: "user_123",
      range,
      filters: { model: ["step-5", "gpt-5.4"] },
    });

    expect(mocks.usageSessionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          primaryModel: { in: ["step-5", "gpt-5.4"] },
        }),
      }),
    );
  });
});

describe("getUsageDashboardSnapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.usageBucketFindMany.mockReset().mockResolvedValue([]);
    mocks.usageSessionFindMany.mockReset().mockResolvedValue([]);
    mocks.deviceFindMany.mockReset().mockResolvedValue([]);
    mocks.getPricingCatalog.mockReset().mockResolvedValue(new Map());
    mocks.resolveOfficialPricingMatch.mockReset().mockReturnValue(null);
    mocks.resolveOfficialPricingProvider.mockReset().mockReturnValue(null);
    mocks.estimateCostUsd.mockReset().mockReturnValue(null);
  });

  it("reuses one current and one previous dataset for every dashboard panel", async () => {
    const snapshot = await getUsageDashboardSnapshot({
      userId: "user_123",
      range,
      filters: {},
    });

    expect(mocks.usageBucketFindMany).toHaveBeenCalledTimes(2);
    expect(mocks.usageSessionFindMany).toHaveBeenCalledTimes(2);
    expect(mocks.usageSessionFindMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        take: 1_000,
        select: expect.objectContaining({
          sessionHash: true,
          primaryModel: true,
          estimatedCostUsd: true,
        }),
      }),
    );
    expect(mocks.usageSessionFindMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ take: 1_000 }),
    );
    expect(mocks.deviceFindMany).toHaveBeenCalledTimes(1);
    expect(snapshot.sessions).toEqual([]);
    expect(snapshot.tokenTrend).toHaveLength(7);
    expect(snapshot.hourlyActivityHeatmap).toHaveLength(7 * 24);
  });

  it("reuses the loaded pricing catalog to backfill null session costs", async () => {
    const catalog = new Map();
    mocks.getPricingCatalog.mockResolvedValue(catalog);
    mocks.resolveOfficialPricingMatch.mockReturnValue({
      providerId: "google",
      providerName: "Google",
      modelId: "gemini-4-hydrogen",
      modelName: "Gemini 4 Hydrogen",
      cost: { input: 1.5, output: 7.5, cache_read: 0.075 },
    });
    mocks.estimateCostUsd.mockReturnValue({
      totalUsd: 0.025,
      inputUsd: 0.01,
      outputUsd: 0.015,
      reasoningUsd: 0,
      cacheUsd: 0,
      cacheCreationUsd: 0,
    });
    mocks.usageSessionFindMany
      .mockResolvedValueOnce([
        {
          id: "session_xhigh",
          sessionHash: "hash_xhigh",
          source: "agy",
          projectKey: "proj_1",
          projectLabel: "Project 54376c",
          deviceId: "dev_1",
          firstMessageAt: new Date("2026-03-25T04:35:00.000Z"),
          lastMessageAt: new Date("2026-03-25T04:36:00.000Z"),
          durationSeconds: 60,
          activeSeconds: 30,
          inputTokens: 8000,
          outputTokens: 3900,
          reasoningTokens: 0,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          totalTokens: 11900,
          primaryModel: "gemini-4-hydrogen-xhigh",
          estimatedCostUsd: null,
          messageCount: 4,
          userMessageCount: 2,
        },
      ])
      .mockResolvedValueOnce([]);

    const snapshot = await getUsageDashboardSnapshot({
      userId: "user_123",
      range,
      filters: {},
    });

    expect(mocks.getPricingCatalog).toHaveBeenCalledOnce();
    expect(snapshot.sessions[0]?.estimatedCostUsd).toBe(0.025);
    expect(snapshot.sessionListTotalCount).toBe(1);
  });

  it("counts only non-empty sessions in sessionListTotalCount while preserving overview session totals", async () => {
    mocks.usageSessionFindMany
      .mockResolvedValueOnce([
        {
          id: "s1",
          sessionHash: "h1",
          source: "cherry-studio",
          projectKey: "proj",
          projectLabel: "Project",
          deviceId: "dev_1",
          firstMessageAt: new Date("2026-03-25T04:00:00.000Z"),
          lastMessageAt: new Date("2026-03-25T04:01:00.000Z"),
          durationSeconds: 60,
          activeSeconds: 30,
          inputTokens: 300,
          outputTokens: 200,
          reasoningTokens: 0,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          totalTokens: 500,
          primaryModel: "claude-opus-5-5",
          estimatedCostUsd: 0.01,
          messageCount: 2,
          userMessageCount: 1,
        },
        {
          id: "s2",
          sessionHash: "h2",
          source: "cherry-studio",
          projectKey: "proj",
          projectLabel: "Project",
          deviceId: "dev_1",
          firstMessageAt: new Date("2026-03-25T03:00:00.000Z"),
          lastMessageAt: new Date("2026-03-25T03:00:10.000Z"),
          durationSeconds: 10,
          activeSeconds: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          totalTokens: 0,
          primaryModel: "",
          estimatedCostUsd: null,
          messageCount: 2,
          userMessageCount: 1,
        },
      ])
      .mockResolvedValueOnce([]);

    const snapshot = await getUsageDashboardSnapshot({
      userId: "user_123",
      range,
      filters: {},
    });

    expect(snapshot.overview.sessions.current).toBe(2);
    expect(snapshot.sessions).toHaveLength(1);
    expect(snapshot.sessions[0]?.id).toBe("s1");
    expect(snapshot.sessionListTotalCount).toBe(1);
  });

  it("builds toolTrend and modelTrend timelines from current buckets and sessions", async () => {
    mocks.resolveOfficialPricingMatch.mockReturnValue({
      providerId: "deepseek",
      providerName: "DeepSeek",
      modelId: "deepseek-flash",
      modelName: "DeepSeek V4.1 Flash",
      cost: { input: 0.15, output: 0.6 },
    });
    mocks.estimateCostUsd.mockReturnValue({
      totalUsd: 0.75,
      inputUsd: 0.15,
      outputUsd: 0.6,
      reasoningUsd: 0,
      cacheUsd: 0,
      cacheCreationUsd: 0,
    });
    mocks.usageBucketFindMany
      .mockResolvedValueOnce([
        {
          id: "b1",
          deviceId: "dev_1",
          source: "zcode",
          model: "deepseek-v4.1-flash-1017",
          projectKey: "proj",
          projectLabel: "Project",
          bucketStart: new Date("2026-03-25T04:00:00.000Z"),
          totalTokens: 1_000_000,
          inputTokens: 500_000,
          outputTokens: 500_000,
          reasoningTokens: 0,
          cachedTokens: 0,
          cacheCreationTokens: 0,
        },
      ])
      .mockResolvedValueOnce([]);
    mocks.usageSessionFindMany
      .mockResolvedValueOnce([
        {
          id: "s1",
          sessionHash: "h1",
          deviceId: "dev_1",
          source: "zcode",
          projectKey: "proj",
          projectLabel: "Project",
          firstMessageAt: new Date("2026-03-25T04:00:00.000Z"),
          lastMessageAt: new Date("2026-03-25T04:05:00.000Z"),
          durationSeconds: 300,
          activeSeconds: 120,
          inputTokens: 500_000,
          outputTokens: 500_000,
          reasoningTokens: 0,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          totalTokens: 1_000_000,
          primaryModel: "deepseek-v4.1-flash-1017",
          estimatedCostUsd: 0.75,
          messageCount: 6,
          userMessageCount: 3,
        },
      ])
      .mockResolvedValueOnce([]);

    const snapshot = await getUsageDashboardSnapshot({
      userId: "user_123",
      range,
      filters: {},
    });

    expect(snapshot.toolTrend.series).toEqual([
      {
        key: "zcode",
        label: "zcode",
        totalTokens: 1_000_000,
        estimatedCostUsd: 0.75,
        totalSeconds: 300,
      },
    ]);
    expect(snapshot.toolTrend.points.at(-1)?.byKey.zcode).toEqual({
      totalTokens: 1_000_000,
      estimatedCostUsd: 0.75,
      totalSeconds: 300,
    });
    expect(snapshot.modelTrend.series).toEqual([
      {
        key: "deepseek-v4.1-flash-1017",
        label: "deepseek-v4.1-flash-1017",
        totalTokens: 1_000_000,
        estimatedCostUsd: 0.75,
        totalSeconds: 0,
      },
    ]);
    expect(
      snapshot.modelTrend.points.at(-1)?.byKey["deepseek-v4.1-flash-1017"],
    ).toEqual({
      totalTokens: 1_000_000,
      estimatedCostUsd: 0.75,
      totalSeconds: 0,
    });
  });

  it("emits RSC-serializable plain objects in dimension trends without polluting Object.prototype", async () => {
    const assertRscPlainObjects = (value: unknown, path = "root") => {
      if (value === null || typeof value !== "object") {
        return;
      }
      if (Array.isArray(value)) {
        value.forEach((item, index) => {
          assertRscPlainObjects(item, `${path}[${index}]`);
        });
        return;
      }
      if (value instanceof Date) {
        return;
      }
      expect(
        Object.getPrototypeOf(value),
        `${path} must have Object.prototype for RSC Flight serialization`,
      ).toBe(Object.prototype);
      for (const [key, nested] of Object.entries(value)) {
        assertRscPlainObjects(nested, `${path}.${key}`);
      }
    };

    mocks.usageBucketFindMany
      .mockResolvedValueOnce([
        {
          id: "b1",
          deviceId: "dev_1",
          source: "codex",
          model: "__proto__",
          projectKey: "proj",
          projectLabel: "Project",
          bucketStart: new Date("2026-03-25T04:00:00.000Z"),
          totalTokens: 500,
          inputTokens: 300,
          outputTokens: 200,
          reasoningTokens: 0,
          cachedTokens: 0,
          cacheCreationTokens: 0,
        },
        {
          id: "b2",
          deviceId: "dev_1",
          source: "codex",
          model: "constructor",
          projectKey: "proj",
          projectLabel: "Project",
          bucketStart: new Date("2026-03-25T04:00:00.000Z"),
          totalTokens: 250,
          inputTokens: 150,
          outputTokens: 100,
          reasoningTokens: 0,
          cachedTokens: 0,
          cacheCreationTokens: 0,
        },
      ])
      .mockResolvedValueOnce([]);

    const snapshot = await getUsageDashboardSnapshot({
      userId: "user_123",
      range,
      filters: {},
    });

    assertRscPlainObjects(snapshot);
    expect("totalTokens" in Object.prototype).toBe(false);

    const lastModelByKey = snapshot.modelTrend.points.at(-1)?.byKey;
    expect(lastModelByKey).toBeDefined();
    expect(Object.getPrototypeOf(lastModelByKey)).toBe(Object.prototype);
    expect(
      Object.getOwnPropertyDescriptor(lastModelByKey, "__proto__")?.value,
    ).toEqual({
      totalTokens: 500,
      estimatedCostUsd: 0,
      totalSeconds: 0,
    });
    expect(lastModelByKey?.constructor).toEqual({
      totalTokens: 250,
      estimatedCostUsd: 0,
      totalSeconds: 0,
    });
  });
});

describe("getTokenTrend", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.usageBucketFindMany.mockReset().mockResolvedValue([]);
    mocks.usageSessionFindMany.mockReset().mockResolvedValue([]);
    mocks.deviceFindMany.mockResolvedValue([]);
    mocks.usageApiKeyFindMany.mockResolvedValue([]);
    mocks.getPricingCatalog.mockResolvedValue(new Map());
    mocks.resolveOfficialPricingMatch.mockReturnValue({
      providerId: "openai",
      providerName: "OpenAI",
      modelId: "gpt-5",
      modelName: "GPT-5",
      cost: { input: 1, output: 2 },
    });
    mocks.estimateCostUsd.mockReturnValue({
      totalUsd: 1.5,
      inputUsd: 0.5,
      outputUsd: 1,
      reasoningUsd: 0,
      cacheUsd: 0,
    });
  });

  it("returns token trend points with estimated cost and total duration", async () => {
    mocks.usageBucketFindMany.mockResolvedValue([
      {
        bucketStart: new Date("2026-03-25T00:00:00.000Z"),
        model: "gpt-5",
        inputTokens: 100,
        outputTokens: 200,
        reasoningTokens: 50,
        cachedTokens: 25,
        cacheCreationTokens: 0,
        totalTokens: 375,
      },
    ]);
    mocks.usageSessionFindMany.mockResolvedValue([
      {
        firstMessageAt: new Date("2026-03-25T12:00:00.000Z"),
        durationSeconds: 1200,
      },
    ]);

    const points = await getTokenTrend({
      userId: "user_123",
      range,
      filters: {},
    });

    expect(points).toHaveLength(7);
    expect(points.at(-1)).toMatchObject({
      label: "2026-03-25",
      totalTokens: 375,
      estimatedCostUsd: 1.5,
      totalSeconds: 1200,
    });
  });
});

describe("getHourlyActivityHeatmap", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.usageBucketFindMany.mockReset().mockResolvedValue([]);
    mocks.usageSessionFindMany.mockReset().mockResolvedValue([]);
    mocks.deviceFindMany.mockResolvedValue([]);
    mocks.usageApiKeyFindMany.mockResolvedValue([]);
    mocks.getPricingCatalog.mockResolvedValue(new Map());
    mocks.resolveOfficialPricingMatch.mockReturnValue({
      providerId: "openai",
      providerName: "OpenAI",
      modelId: "gpt-5",
      modelName: "GPT-5",
      cost: { input: 1, output: 2 },
    });
    mocks.estimateCostUsd.mockReturnValue({
      totalUsd: 1.5,
      inputUsd: 0.5,
      outputUsd: 1,
      reasoningUsd: 0,
      cacheUsd: 0,
    });
  });

  it("aggregates buckets and active time by local weekday and hour", async () => {
    mocks.usageBucketFindMany.mockResolvedValue([
      {
        bucketStart: new Date("2026-03-25T01:00:00.000Z"),
        model: "gpt-5",
        inputTokens: 100,
        outputTokens: 40,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 140,
      },
    ]);
    mocks.usageSessionFindMany.mockResolvedValue([
      {
        firstMessageAt: new Date("2026-03-25T01:10:00.000Z"),
        activeSeconds: 900,
      },
    ]);

    const cells = await getHourlyActivityHeatmap({
      userId: "user_123",
      range: {
        ...range,
        timezone: "Asia/Shanghai",
      },
      filters: {},
    });

    expect(cells).toHaveLength(7 * 24);
    expect(cells.find((cell) => cell.weekday === 3 && cell.hour === 9)).toEqual(
      {
        weekday: 3,
        hour: 9,
        inputTokens: 100,
        outputTokens: 40,
        totalTokens: 140,
        estimatedCostUsd: 1.5,
        activeSeconds: 900,
        sessions: 1,
      },
    );
  });
});

describe("getOverviewMetrics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.usageBucketFindMany.mockReset().mockResolvedValue([]);
    mocks.usageSessionFindMany.mockReset().mockResolvedValue([]);
    mocks.deviceFindMany.mockResolvedValue([]);
    mocks.usageApiKeyFindMany.mockResolvedValue([]);
    mocks.getPricingCatalog.mockResolvedValue(null);
    mocks.resolveOfficialPricingMatch.mockReturnValue(null);
    mocks.estimateCostUsd.mockReturnValue(null);
    mocks.tokenCountToNumber.mockImplementation(
      (v: number | bigint | null | undefined) =>
        typeof v === "number" ? v : 0,
    );
  });

  it("returns overview metrics with current and previous deltas", async () => {
    // Current period: 1 bucket + 1 session
    mocks.usageBucketFindMany
      .mockResolvedValueOnce([
        {
          bucketStart: new Date("2026-03-25T00:00:00.000Z"),
          totalTokens: 500,
          inputTokens: 200,
          outputTokens: 200,
          reasoningTokens: 50,
          cachedTokens: 50,
          cacheCreationTokens: 0,
        },
      ])
      // Previous period: empty
      .mockResolvedValueOnce([]);

    mocks.usageSessionFindMany
      .mockResolvedValueOnce([
        {
          activeSeconds: 600,
          durationSeconds: 1200,
          messageCount: 12,
          userMessageCount: 5,
        },
      ])
      .mockResolvedValueOnce([]);

    const result = await getOverviewMetrics({
      userId: "user_123",
      range,
      filters: {},
    });

    // current totalTokens=500, previous=0, delta=500
    expect(result.totalTokens).toEqual({
      current: 500,
      previous: 0,
      delta: 500,
    });
    // current sessions=1, previous=0
    expect(result.sessions).toEqual({
      current: 1,
      previous: 0,
      delta: 1,
    });
    expect(result.messages).toEqual({
      current: 12,
      previous: 0,
      delta: 12,
    });
  });
});

describe("getActivityTrend", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.usageBucketFindMany.mockReset().mockResolvedValue([]);
    mocks.usageSessionFindMany.mockReset().mockResolvedValue([]);
    mocks.deviceFindMany.mockResolvedValue([]);
    mocks.usageApiKeyFindMany.mockResolvedValue([]);
    mocks.getPricingCatalog.mockResolvedValue(null);
    mocks.resolveOfficialPricingMatch.mockReturnValue(null);
    mocks.estimateCostUsd.mockReturnValue(null);
    mocks.tokenCountToNumber.mockImplementation(
      (v: number | bigint | null | undefined) =>
        typeof v === "number" ? v : 0,
    );
  });

  it("returns activity trend points aggregated by session data", async () => {
    mocks.usageSessionFindMany.mockResolvedValue([
      {
        firstMessageAt: new Date("2026-03-25T12:00:00.000Z"),
        activeSeconds: 300,
        durationSeconds: 900,
        messageCount: 8,
        userMessageCount: 3,
      },
    ]);

    const points = await getActivityTrend({
      userId: "user_123",
      range,
      filters: {},
    });

    // 7 days range => 7 points
    expect(points).toHaveLength(7);
    const lastPoint = points.at(-1);
    expect(lastPoint).toMatchObject({
      label: "2026-03-25",
      activeSeconds: 300,
      totalSeconds: 900,
      sessions: 1,
      messages: 8,
      userMessages: 3,
    });
  });
});

describe("getPricingSummaryAndRows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.usageBucketFindMany.mockReset().mockResolvedValue([]);
    mocks.usageSessionFindMany.mockReset().mockResolvedValue([]);
    mocks.deviceFindMany.mockResolvedValue([]);
    mocks.usageApiKeyFindMany.mockResolvedValue([]);
    mocks.getPricingCatalog.mockResolvedValue(new Map());
    mocks.resolveOfficialPricingMatch.mockReturnValue(null);
    mocks.resolveOfficialPricingProvider.mockReturnValue(null);
    mocks.estimateCostUsd.mockReturnValue(null);
    mocks.tokenCountToNumber.mockImplementation(
      (v: number | bigint | null | undefined) =>
        typeof v === "number" ? v : 0,
    );
  });

  it("returns empty pricing summary when no buckets exist", async () => {
    const result = await getPricingSummaryAndRows({
      userId: "user_123",
      range,
      filters: {},
    });

    expect(result.modelPricingRows).toHaveLength(0);
    expect(result.summary.currentUsd).toBe(0);
    expect(result.summary.previousUsd).toBe(0);
    expect(result.summary.deltaUsd).toBe(0);
    expect(result.summary.coverage).toBe(0);
    expect(result.summary.pricedModels).toBe(0);
    expect(result.summary.totalModels).toBe(0);
  });

  it("returns pricing summary with model rows when data exists", async () => {
    mocks.resolveOfficialPricingMatch.mockReturnValue({
      providerId: "openai",
      providerName: "OpenAI",
      modelId: "gpt-5",
      modelName: "GPT-5",
      cost: { input: 2, output: 8 },
    });
    mocks.resolveOfficialPricingProvider.mockReturnValue({
      providerId: "openai",
      providerName: "OpenAI",
    });
    mocks.estimateCostUsd.mockReturnValue({
      totalUsd: 0.5,
      inputUsd: 0.1,
      outputUsd: 0.3,
      reasoningUsd: 0.05,
      cacheUsd: 0.05,
    });

    // Use mockImplementationOnce to control the order:
    // First call = current buckets, second call = previous buckets
    mocks.usageBucketFindMany
      .mockImplementationOnce(() =>
        Promise.resolve([
          {
            model: "gpt-5",
            totalTokens: 1000,
            inputTokens: 500,
            outputTokens: 400,
            reasoningTokens: 50,
            cachedTokens: 50,
            cacheCreationTokens: 0,
            bucketStart: new Date("2026-03-25T00:00:00.000Z"),
            userId: "user_123",
            deviceId: "device-1",
            source: "codex",
            projectKey: "proj-1",
            projectLabel: "Project 1",
          },
        ]),
      )
      .mockImplementationOnce(() => Promise.resolve([]));

    const result = await getPricingSummaryAndRows({
      userId: "user_123",
      range,
      filters: {},
    });

    expect(result.modelPricingRows).toHaveLength(1);
    expect(result.modelPricingRows[0].rawModel).toBe("gpt-5");
    expect(result.modelPricingRows[0].estimatedCostUsd).toBe(0.5);
    expect(result.summary.currentUsd).toBe(0.5);
    expect(result.summary.previousUsd).toBe(0);
    expect(result.summary.deltaUsd).toBe(0.5);
    expect(result.summary.coverage).toBe(1);
    expect(result.summary.pricedModels).toBe(1);
    expect(result.summary.totalModels).toBe(1);
  });
});

describe("getLastSyncedAt", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.usageBucketFindMany.mockResolvedValue([]);
    mocks.usageSessionFindMany.mockResolvedValue([]);
    mocks.deviceFindMany.mockResolvedValue([]);
    mocks.usageApiKeyFindMany.mockResolvedValue([]);
    mocks.getPricingCatalog.mockResolvedValue(null);
    mocks.resolveOfficialPricingMatch.mockReturnValue(null);
    mocks.estimateCostUsd.mockReturnValue(null);
    mocks.tokenCountToNumber.mockImplementation(
      (v: number | bigint | null | undefined) =>
        typeof v === "number" ? v : 0,
    );
  });

  it("returns the most recent updatedAt timestamp across sources", async () => {
    const bucketDate = new Date("2026-03-24T10:00:00.000Z");
    const sessionDate = new Date("2026-03-25T15:00:00.000Z");
    const deviceDate = new Date("2026-03-23T08:00:00.000Z");

    mocks.usageBucketFindFirst.mockResolvedValue({
      updatedAt: bucketDate,
    });
    mocks.usageSessionFindFirst.mockResolvedValue({
      updatedAt: sessionDate,
    });
    mocks.deviceFindFirst.mockResolvedValue({
      lastSeenAt: deviceDate,
    });

    const result = await getLastSyncedAt("user_123");

    // sessionDate is the latest
    expect(result).toEqual(sessionDate);
  });

  it("returns null when all sources have no records", async () => {
    mocks.usageBucketFindFirst.mockResolvedValue(null);
    mocks.usageSessionFindFirst.mockResolvedValue(null);
    mocks.deviceFindFirst.mockResolvedValue(null);

    const result = await getLastSyncedAt("user_123");

    expect(result).toBeNull();
  });
});
