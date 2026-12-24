import { hostname } from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ApiSettings,
  SessionMetadata,
  TokenBucket,
  UploadSessionMetadata,
  UploadTokenBucket,
} from "../domain/types";
import {
  buildUploadManifestScope,
  createUploadManifest,
  type UploadManifest,
} from "../domain/upload-manifest";
import { getIngestPayloadSize } from "../infrastructure/api/client";
import { getOrCreateDeviceId } from "../infrastructure/config/manager";
import { tryAcquireSyncLock } from "../infrastructure/runtime/lock";
import {
  markSyncFailed,
  markSyncSucceeded,
} from "../infrastructure/runtime/state";
import {
  loadUploadManifest,
  saveUploadManifest,
} from "../infrastructure/runtime/upload-manifest";
import { type AllParsersResult, runAllParsers } from "./parser-service";
import {
  buildUploadBatches,
  computeInterBatchDelayMs,
  filterValidUploadRecords,
  formatBytes,
  MAX_INGEST_PAYLOAD_BYTES,
  renderProgressBar,
  runSync,
  shouldSyncAchievementsForBatch,
  TARGET_INGEST_BATCH_BYTES,
  toUploadBuckets,
  toUploadSessions,
  UPLOAD_BUCKET_BATCH_SIZE,
  UPLOAD_SESSION_BATCH_SIZE,
} from "./sync-service";

const syncApi = vi.hoisted(() => ({
  fetchSettings: vi.fn(),
  deleteDeviceData: vi.fn(),
  ingest: vi.fn(),
  release: vi.fn(),
}));
const projectIdentityCalls = vi.hoisted(() => vi.fn());

vi.mock("../domain/project-identity", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../domain/project-identity")>();
  return {
    ...actual,
    toProjectIdentity: (
      input: Parameters<typeof actual.toProjectIdentity>[0],
    ) => {
      projectIdentityCalls(input.project);
      return actual.toProjectIdentity(input);
    },
  };
});

vi.mock("../infrastructure/api/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../infrastructure/api/client")>();
  return {
    ...actual,
    ApiClient: class {
      fetchSettings = syncApi.fetchSettings;
      deleteDeviceData = syncApi.deleteDeviceData;
      ingest = syncApi.ingest;
    },
  };
});
vi.mock("../infrastructure/config/manager", () => ({
  getOrCreateDeviceId: vi.fn(),
}));
vi.mock("../infrastructure/runtime/lock", () => ({
  tryAcquireSyncLock: vi.fn(),
  describeExistingSyncLock: vi.fn(),
}));
vi.mock("../infrastructure/runtime/state", () => ({
  markSyncStarted: vi.fn(),
  markSyncFailed: vi.fn(),
  markSyncSucceeded: vi.fn(),
}));
vi.mock("../infrastructure/runtime/upload-manifest", () => ({
  loadUploadManifest: vi.fn(),
  saveUploadManifest: vi.fn(),
}));
vi.mock("./parser-service", () => ({ runAllParsers: vi.fn() }));
vi.mock("../utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe("sync-service helpers", () => {
  describe("formatBytes", () => {
    it("formats bytes", () => {
      expect(formatBytes(0)).toBe("0B");
      expect(formatBytes(512)).toBe("512B");
    });

    it("formats kilobytes", () => {
      expect(formatBytes(1024)).toBe("1.0KB");
      expect(formatBytes(1536)).toBe("1.5KB");
    });

    it("formats megabytes", () => {
      expect(formatBytes(1024 * 1024)).toBe("1.0MB");
      expect(formatBytes(5 * 1024 * 1024)).toBe("5.0MB");
    });
  });

  describe("renderProgressBar", () => {
    it("renders empty bar", () => {
      const bar = renderProgressBar(0);
      expect(bar).toContain("░");
      expect(bar).not.toContain("█");
    });

    it("renders full bar", () => {
      const bar = renderProgressBar(1);
      expect(bar).toContain("█");
      expect(bar).not.toContain("░");
    });

    it("clamps negative progress", () => {
      const bar = renderProgressBar(-1);
      expect(bar).toContain("░");
      expect(bar).not.toContain("█");
    });

    it("clamps progress > 1", () => {
      const bar = renderProgressBar(2);
      expect(bar).toContain("█");
      expect(bar).not.toContain("░");
    });
  });

  describe("shouldSyncAchievementsForBatch", () => {
    it("defers intermediate batches and syncs the final batch", () => {
      expect(shouldSyncAchievementsForBatch(0, 3)).toBe(false);
      expect(shouldSyncAchievementsForBatch(1, 3)).toBe(false);
      expect(shouldSyncAchievementsForBatch(2, 3)).toBe(true);
    });

    it("synchronizes a single-batch upload", () => {
      expect(shouldSyncAchievementsForBatch(0, 1)).toBe(true);
    });
  });

  describe("buildUploadBatches", () => {
    const device = { deviceId: "device-1234", hostname: "test-host" };

    function createSession(
      sessionHash: string,
      projectLabel: string,
    ): UploadSessionMetadata {
      return {
        source: "codex",
        projectKey: sessionHash,
        projectLabel,
        sessionHash,
        deviceId: device.deviceId,
        hostname: device.hostname,
        firstMessageAt: "2026-01-01T00:00:00.000Z",
        lastMessageAt: "2026-01-01T00:01:00.000Z",
        durationSeconds: 60,
        activeSeconds: 30,
        messageCount: 2,
        userMessageCount: 1,
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 150,
        primaryModel: "gpt-5.4",
        modelUsages: [],
      };
    }

    it("splits multi-record batches down to the soft target byte budget while keeping single large records under 8MB", () => {
      const mediumLabel = "x".repeat(350 * 1024);
      const batches = buildUploadBatches(
        device,
        [],
        [
          createSession("session-a", mediumLabel),
          createSession("session-b", mediumLabel),
        ],
      );

      expect(
        batches.map((batch) =>
          batch.sessions.map((session) => session.sessionHash),
        ),
      ).toEqual([["session-a"], ["session-b"]]);
      for (const batch of batches) {
        expect(
          getIngestPayloadSize(device, batch.buckets, batch.sessions, {
            syncAchievements: true,
          }),
        ).toBeLessThanOrEqual(TARGET_INGEST_BATCH_BYTES);
      }

      // A single record larger than TARGET_INGEST_BATCH_BYTES but within
      // MAX_INGEST_PAYLOAD_BYTES (8MB) is still allowed in its own batch.
      const largeSingleLabel = "x".repeat(2 * 1024 * 1024);
      const singleBatches = buildUploadBatches(
        device,
        [],
        [createSession("single-large", largeSingleLabel)],
      );
      expect(singleBatches).toHaveLength(1);
      expect(
        getIngestPayloadSize(
          device,
          singleBatches[0].buckets,
          singleBatches[0].sessions,
          { syncAchievements: true },
        ),
      ).toBeLessThanOrEqual(MAX_INGEST_PAYLOAD_BYTES);
    });

    it("slices large counts using the gentler client bucket and session batch limits", () => {
      const sessions = Array.from(
        { length: UPLOAD_SESSION_BATCH_SIZE + 5 },
        (_, i) => createSession(`session-${i}`, "proj"),
      );
      const batches = buildUploadBatches(device, [], sessions);
      expect(batches).toHaveLength(2);
      expect(batches[0].sessions).toHaveLength(UPLOAD_SESSION_BATCH_SIZE);
      expect(batches[1].sessions).toHaveLength(5);
    });

    it("rejects a single record that exceeds the byte limit", () => {
      const oversizedLabel = "x".repeat(MAX_INGEST_PAYLOAD_BYTES);

      expect(() =>
        buildUploadBatches(
          device,
          [],
          [createSession("oversized", oversizedLabel)],
        ),
      ).toThrow("A single usage record exceeds the 8.0MB ingest payload limit");
    });

    it("separates one large bucket from one large session", () => {
      const largeLabel = "x".repeat(5 * 1024 * 1024);
      const bucket: UploadTokenBucket = {
        source: "codex",
        model: "gpt-5.4",
        projectKey: "project-a",
        projectLabel: largeLabel,
        bucketStart: "2026-01-01T00:00:00.000Z",
        deviceId: device.deviceId,
        hostname: device.hostname,
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 150,
      };

      const batches = buildUploadBatches(
        device,
        [bucket],
        [createSession("session-a", largeLabel)],
      );

      expect(batches).toHaveLength(2);
      expect(batches[0]).toMatchObject({
        buckets: [{ projectKey: "project-a" }],
        sessions: [],
      });
      expect(batches[1]).toMatchObject({
        buckets: [],
        sessions: [{ sessionHash: "session-a" }],
      });
    });
  });

  describe("computeInterBatchDelayMs", () => {
    it("steps up pacing gradually for multi-batch uploads", () => {
      expect(computeInterBatchDelayMs(0)).toBe(0);
      expect(computeInterBatchDelayMs(1)).toBe(150);
      expect(computeInterBatchDelayMs(5)).toBe(150);
      expect(computeInterBatchDelayMs(6)).toBe(300);
      expect(computeInterBatchDelayMs(20)).toBe(300);
      expect(computeInterBatchDelayMs(21)).toBe(500);
    });
  });

  describe("filterValidUploadRecords", () => {
    function makeBucket(
      model: string,
      overrides: Partial<UploadTokenBucket> = {},
    ): UploadTokenBucket {
      return {
        source: "claude-code",
        model,
        projectKey: "proj",
        projectLabel: "proj",
        bucketStart: "2026-09-26T08:00:00.000Z",
        deviceId: "dev1",
        hostname: "test",
        inputTokens: 10_000,
        outputTokens: 1_000,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 11_000,
        ...overrides,
      };
    }

    it("keeps heavy swarm/continuous-mode buckets (>500M) while skipping runaway ceilings and zero-prompt explosions", () => {
      const nowMs = Date.parse("2026-09-26T09:00:00.000Z");
      const result = filterValidUploadRecords(
        [
          makeBucket("swarm-cached-ok", {
            inputTokens: 600_000_000,
            outputTokens: 50_000_000,
            cachedTokens: 2_500_000_000,
            totalTokens: 3_150_000_000,
          }),
          makeBucket("missing-input-ok", {
            inputTokens: 0,
            outputTokens: 15_000_000,
            totalTokens: 15_000_000,
          }),
          makeBucket("input-over-1t", {
            inputTokens: 1_000_000_000_001,
            outputTokens: 1_000,
            totalTokens: 1_000_000_001_001,
          }),
          makeBucket("output-over-1t", {
            inputTokens: 100_000,
            outputTokens: 1_000_000_000_001,
            totalTokens: 1_000_000_100_001,
          }),
          makeBucket("zero-prompt-over-100m", {
            inputTokens: 250,
            outputTokens: 124_000_000,
            totalTokens: 124_000_250,
          }),
        ],
        [],
        nowMs,
      );

      expect(result.buckets.map((bucket) => bucket.model)).toEqual([
        "swarm-cached-ok",
        "missing-input-ok",
      ]);
      expect(result.skippedBuckets).toBe(3);
      expect(result.skippedSessions).toBe(0);
    });

    it("keeps heavy multi-agent cached buckets (PR #119) and skips values above the 1e12 ceiling", () => {
      const nowMs = Date.parse("2026-11-18T13:00:00.000Z");
      const result = filterValidUploadRecords(
        [
          makeBucket("multi-agent-cached-ok", {
            bucketStart: "2026-11-18T12:00:00.000Z",
            inputTokens: 11_177_740,
            outputTokens: 295_486,
            reasoningTokens: 310_817,
            cachedTokens: 400_662_400,
            totalTokens: 412_446_443,
          }),
          makeBucket("cached-over-1t", {
            bucketStart: "2026-11-18T12:00:00.000Z",
            inputTokens: 100_000,
            outputTokens: 10_000,
            cachedTokens: 1_000_000_000_001,
            totalTokens: 1_000_000_110_001,
          }),
          makeBucket("cache-creation-over-1t", {
            bucketStart: "2026-11-18T12:00:00.000Z",
            inputTokens: 100_000,
            outputTokens: 10_000,
            cacheCreationTokens: 1_000_000_000_001,
            totalTokens: 1_000_000_110_001,
          }),
        ],
        [],
        nowMs,
      );

      expect(result.buckets.map((bucket) => bucket.model)).toEqual([
        "multi-agent-cached-ok",
      ]);
      expect(result.skippedBuckets).toBe(2);
      expect(result.skippedSessions).toBe(0);
    });

    it("keeps multi-billion cached-read sessions while skipping sessions exceeding the 1e13 session token ceiling", () => {
      const nowMs = Date.parse("2026-12-09T09:00:00.000Z");
      const baseSession = {
        source: "codex",
        projectKey: "proj",
        projectLabel: "proj",
        deviceId: "dev1",
        hostname: "test",
        firstMessageAt: "2026-12-09T01:00:00.000Z",
        lastMessageAt: "2026-12-09T08:00:00.000Z",
        durationSeconds: 25_200,
        activeSeconds: 3_600,
        messageCount: 500,
        userMessageCount: 100,
        inputTokens: 3_426_833,
        outputTokens: 19_015_347,
        reasoningTokens: 0,
        cachedTokens: 2_675_655_780,
        cacheCreationTokens: 106_903,
        totalTokens: 2_698_204_863,
        primaryModel: "gpt-6-luna",
        modelUsages: [
          {
            model: "gpt-6-luna",
            inputTokens: 3_426_833,
            outputTokens: 19_015_347,
            reasoningTokens: 0,
            cachedTokens: 2_675_655_780,
            cacheCreationTokens: 106_903,
            totalTokens: 2_698_204_863,
          },
        ],
      };

      const result = filterValidUploadRecords(
        [],
        [
          { ...baseSession, sessionHash: "long-cached-ok" },
          {
            ...baseSession,
            sessionHash: "field-over-ceiling",
            cachedTokens: 10_000_000_000_001,
            totalTokens: 10_000_000_000_001,
            modelUsages: [],
          },
          {
            ...baseSession,
            sessionHash: "summed-models-over-ceiling",
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            cacheCreationTokens: 0,
            totalTokens: 0,
            modelUsages: [
              {
                model: "gpt-6-luna",
                inputTokens: 0,
                outputTokens: 0,
                reasoningTokens: 0,
                cachedTokens: 10_000_000_000_000,
                cacheCreationTokens: 0,
                totalTokens: 10_000_000_000_000,
              },
              {
                model: "claude-opus-4-6",
                inputTokens: 0,
                outputTokens: 0,
                reasoningTokens: 0,
                cachedTokens: 1,
                cacheCreationTokens: 0,
                totalTokens: 1,
              },
            ],
          },
          {
            ...baseSession,
            sessionHash: "total-over-5x-ceiling",
            totalTokens: 50_000_000_000_001,
            modelUsages: [],
          },
        ],
        nowMs,
      );

      expect(result.sessions.map((session) => session.sessionHash)).toEqual([
        "long-cached-ok",
      ]);
      expect(result.skippedSessions).toBe(3);
    });
  });

  describe("toUploadBuckets", () => {
    const settings = {
      schemaVersion: 2 as const,
      projectHashSalt: "salt",
      projectMode: "hashed" as const,
      timezone: "UTC",
    };
    const device = { deviceId: "dev1", hostname: "test" };

    it("converts empty buckets", () => {
      expect(toUploadBuckets([], settings, device)).toEqual([]);
    });

    it("converts single bucket", () => {
      const buckets = [
        {
          source: "test",
          model: "gpt-4",
          project: "my-project",
          bucketStart: "2026-01-01T00:00:00Z",
          hostname: "test",
          inputTokens: 100,
          outputTokens: 50,
          reasoningTokens: 10,
          cachedTokens: 20,
          cacheCreationTokens: 0,
          totalTokens: 160,
        },
      ];
      const result = toUploadBuckets(buckets, settings, device);
      expect(result).toHaveLength(1);
      expect(result[0].source).toBe("test");
      expect(result[0].inputTokens).toBe(100);
      expect(result[0].deviceId).toBe("dev1");
    });

    it("aggregates buckets with same key", () => {
      const buckets = [
        {
          source: "test",
          model: "gpt-4",
          project: "proj",
          bucketStart: "2026-01-01T00:00:00Z",
          hostname: "test",
          inputTokens: 100,
          outputTokens: 50,
          reasoningTokens: 0,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          totalTokens: 150,
        },
        {
          source: "test",
          model: "gpt-4",
          project: "proj",
          bucketStart: "2026-01-01T00:00:00Z",
          hostname: "test",
          inputTokens: 200,
          outputTokens: 100,
          reasoningTokens: 0,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          totalTokens: 300,
        },
      ];
      const result = toUploadBuckets(buckets, settings, device);
      expect(result).toHaveLength(1);
      expect(result[0].inputTokens).toBe(300);
      expect(result[0].outputTokens).toBe(150);
    });

    it("defaults reasoningTokens and cachedTokens to 0 when undefined", () => {
      // Deliberately violates TokenBucket: this guards the runtime fallback for
      // parsers that omit the optional token counts, which the type cannot express.
      const buckets = [
        {
          source: "test",
          model: "gpt-4",
          project: "proj",
          bucketStart: "2026-01-01T00:00:00Z",
          hostname: "test",
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
        },
      ] as unknown as TokenBucket[];
      const result = toUploadBuckets(buckets, settings, device);
      expect(result[0].reasoningTokens).toBe(0);
      expect(result[0].cachedTokens).toBe(0);
    });
  });

  describe("toUploadSessions", () => {
    const settings = {
      schemaVersion: 2 as const,
      projectHashSalt: "salt",
      projectMode: "hashed" as const,
      timezone: "UTC",
    };
    const device = { deviceId: "dev1", hostname: "test" };

    it("converts empty sessions", () => {
      expect(toUploadSessions([], settings, device)).toEqual([]);
    });

    it("converts sessions with all fields", () => {
      const sessions = [
        {
          source: "test",
          project: "my-project",
          sessionHash: "hash1",
          hostname: "test",
          firstMessageAt: "2026-01-01T00:00:00Z",
          lastMessageAt: "2026-01-01T01:00:00Z",
          durationSeconds: 3600,
          activeSeconds: 1800,
          messageCount: 10,
          userMessageCount: 5,
          userPromptHours: [0],
          inputTokens: 100,
          outputTokens: 50,
          reasoningTokens: 20,
          cachedTokens: 10,
          cacheCreationTokens: 0,
          totalTokens: 150,
          primaryModel: "gpt-4",
          modelUsages: [],
        },
      ];
      const result = toUploadSessions(sessions, settings, device);
      expect(result).toHaveLength(1);
      expect(result[0].sessionHash).toBe("hash1");
      expect(result[0].deviceId).toBe("dev1");
      expect(result[0].primaryModel).toBe("gpt-4");
    });
  });
});

describe("runSync rebuild safeguards", () => {
  const config = {
    apiKey: "ta_test",
    apiUrl: "https://example.com",
    deviceId: "device-current",
  };
  const device = {
    deviceId: config.deviceId,
    hostname: hostname().replace(/\.local$/, ""),
  };
  const settings: ApiSettings = {
    schemaVersion: 2,
    projectMode: "hashed",
    projectHashSalt: "salt",
    timezone: "UTC",
  };
  const options = { quiet: true, throws: true };
  let manifest: UploadManifest | null;
  let snapshot: AllParsersResult;

  function bucket(index = 0): TokenBucket {
    return {
      source: "codex",
      model: `model-${index}`,
      project: "project",
      bucketStart: "2026-07-10T03:00:00.000Z",
      hostname: device.hostname,
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 20,
      reasoningTokens: 10,
      cacheCreationTokens: 0,
      totalTokens: 180,
    };
  }

  function session(index = 0): SessionMetadata {
    return {
      source: "codex",
      project: "project",
      sessionHash: `session-${index}`,
      hostname: device.hostname,
      firstMessageAt: "2026-07-10T03:00:00.000Z",
      lastMessageAt: "2026-07-10T03:01:00.000Z",
      durationSeconds: 60,
      activeSeconds: 30,
      messageCount: 2,
      userMessageCount: 1,
      userPromptHours: [],
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 20,
      reasoningTokens: 10,
      cacheCreationTokens: 0,
      totalTokens: 180,
      primaryModel: "model-0",
      modelUsages: [],
    };
  }

  function rememberSnapshot(): void {
    manifest = createUploadManifest({
      buckets: toUploadBuckets(snapshot.buckets, settings, device),
      sessions: toUploadSessions(snapshot.sessions, settings, device),
      scope: buildUploadManifestScope({ ...config, settings }),
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    manifest = null;
    snapshot = {
      buckets: [bucket()],
      sessions: [session()],
      parserResults: [],
      failedSources: [],
    };
    syncApi.fetchSettings.mockReset().mockResolvedValue(settings);
    syncApi.deleteDeviceData
      .mockReset()
      .mockResolvedValue({ deletedBuckets: 1, deletedSessions: 1 });
    syncApi.ingest
      .mockReset()
      .mockImplementation(async (_device, buckets, sessions = []) => ({
        ingested: buckets.length,
        sessions: sessions.length,
      }));
    vi.mocked(getOrCreateDeviceId).mockReturnValue(config.deviceId);
    vi.mocked(tryAcquireSyncLock).mockReturnValue({ release: syncApi.release });
    vi.mocked(runAllParsers)
      .mockReset()
      .mockImplementation(async () => snapshot);
    vi.mocked(loadUploadManifest).mockImplementation(() => manifest);
    vi.mocked(saveUploadManifest)
      .mockReset()
      .mockImplementation((next) => {
        manifest = structuredClone(next);
      });
  });

  it("keeps normal incremental sync free of remote deletions", async () => {
    rememberSnapshot();
    expect(await runSync(config, options)).toEqual({ buckets: 0, sessions: 0 });
    expect(syncApi.deleteDeviceData).not.toHaveBeenCalled();
    expect(syncApi.ingest).not.toHaveBeenCalled();
    expect(saveUploadManifest).not.toHaveBeenCalled();
    expect(markSyncSucceeded).toHaveBeenCalledWith("manual", {
      buckets: 0,
      sessions: 0,
    });
  });

  it.each([
    "buckets",
    "sessions",
  ] as const)("saves the manifest after %s disappear from a no-upload snapshot", async (kind) => {
    rememberSnapshot();
    if (!manifest) throw new Error("fixture");
    manifest[kind].obsolete = "old-hash";

    expect(await runSync(config, options)).toEqual({
      buckets: 0,
      sessions: 0,
    });
    expect(syncApi.ingest).not.toHaveBeenCalled();
    expect(saveUploadManifest).toHaveBeenCalledOnce();
    expect(manifest[kind].obsolete).toBeUndefined();
  });

  it("uploads and saves everything on a first sync or a changed server scope", async () => {
    expect(await runSync(config, options)).toEqual({ buckets: 1, sessions: 1 });
    expect(saveUploadManifest).toHaveBeenCalledOnce();

    if (!manifest) throw new Error("fixture");
    manifest.scope.apiKeyHash = "previous-key";
    vi.mocked(saveUploadManifest).mockClear();
    syncApi.ingest.mockClear();
    expect(await runSync(config, options)).toEqual({ buckets: 1, sessions: 1 });
    expect(syncApi.deleteDeviceData).not.toHaveBeenCalled();
    expect(syncApi.ingest).toHaveBeenCalledOnce();
    expect(saveUploadManifest).toHaveBeenCalledOnce();
  });

  it("resolves each project once across buckets and sessions per sync", async () => {
    snapshot.buckets = [
      bucket(0),
      bucket(1),
      { ...bucket(2), project: "other" },
    ];
    snapshot.sessions = [session(0), { ...session(1), project: "other" }];

    expect(await runSync(config, options)).toEqual({ buckets: 3, sessions: 2 });
    expect(projectIdentityCalls.mock.calls.map(([project]) => project)).toEqual(
      ["project", "other"],
    );
    const [uploadedBuckets, uploadedSessions] =
      syncApi.ingest.mock.calls[0].slice(1, 3) as [
        UploadTokenBucket[],
        UploadSessionMetadata[],
      ];
    expect(uploadedBuckets[0].projectKey).toBe(uploadedBuckets[1].projectKey);
    expect(uploadedBuckets[0].projectKey).toBe(uploadedSessions[0].projectKey);
    expect(uploadedBuckets[2].projectKey).toBe(uploadedSessions[1].projectKey);

    projectIdentityCalls.mockClear();
    expect(await runSync(config, options)).toEqual({ buckets: 0, sessions: 0 });
    expect(projectIdentityCalls.mock.calls.map(([project]) => project)).toEqual(
      ["project", "other"],
    );
    expect(syncApi.ingest).toHaveBeenCalledOnce();
  });

  it.each([
    "project_identity",
    "snapshot_protocol",
  ])("preserves automatic snapshot replacement for %s changes", async (reason) => {
    rememberSnapshot();
    if (!manifest) throw new Error("fixture");
    if (reason === "project_identity") manifest.scope.projectMode = "raw";
    else manifest.scope.snapshotProtocolVersion = 0;
    expect(await runSync(config, options)).toEqual({ buckets: 1, sessions: 1 });
    expect(syncApi.ingest).toHaveBeenCalledOnce();
    expect(syncApi.deleteDeviceData).toHaveBeenCalledExactlyOnceWith(
      config.deviceId,
    );
    expect(saveUploadManifest).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        buckets: {},
        sessions: {},
        pendingResetDeviceId: config.deviceId,
      }),
    );
    expect(manifest?.pendingResetDeviceId).toBeUndefined();
    expect(saveUploadManifest).toHaveBeenCalledTimes(3);
  });

  it("retries automatic privacy cleanup after an interrupted replacement", async () => {
    rememberSnapshot();
    if (!manifest) throw new Error("fixture");
    manifest.scope.projectMode = "raw";
    syncApi.deleteDeviceData.mockRejectedValueOnce(new Error("delete timeout"));
    await expect(runSync(config, options)).rejects.toThrow("delete timeout");
    expect(manifest).toMatchObject({
      scope: { projectMode: "raw" },
      buckets: {},
      sessions: {},
      pendingResetDeviceId: config.deviceId,
    });
    expect(markSyncSucceeded).not.toHaveBeenCalled();
    expect(await runSync(config, options)).toEqual({ buckets: 1, sessions: 1 });
    expect(syncApi.deleteDeviceData).toHaveBeenCalledTimes(2);
    expect(manifest?.scope.projectMode).toBe("hashed");
    expect(manifest?.pendingResetDeviceId).toBeUndefined();
  });

  it("does not delete a privacy snapshot when any parser reports incomplete data", async () => {
    rememberSnapshot();
    if (!manifest) throw new Error("fixture");
    manifest.scope.projectMode = "raw";
    snapshot.failedSources = ["codex"];
    await expect(runSync(config, options)).rejects.toThrow(
      "incomplete or failed parsers",
    );
    expect(syncApi.deleteDeviceData).not.toHaveBeenCalled();
    expect(saveUploadManifest).not.toHaveBeenCalled();
  });

  it("forces all current buckets and sessions to upload after an explicit rebuild", async () => {
    rememberSnapshot();
    expect(await runSync(config, { ...options, rebuild: true })).toEqual({
      buckets: 1,
      sessions: 1,
    });
    expect(syncApi.deleteDeviceData).toHaveBeenCalledExactlyOnceWith(
      config.deviceId,
    );
    expect(syncApi.ingest).toHaveBeenCalledWith(
      device,
      toUploadBuckets(snapshot.buckets, settings, device),
      toUploadSessions(snapshot.sessions, settings, device),
      undefined,
      { syncAchievements: true },
    );
    expect(saveUploadManifest).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        buckets: {},
        sessions: {},
        pendingResetDeviceId: config.deviceId,
      }),
    );
    expect(saveUploadManifest).toHaveBeenCalledTimes(3);
    expect(
      vi.mocked(saveUploadManifest).mock.invocationCallOrder[0],
    ).toBeLessThan(syncApi.deleteDeviceData.mock.invocationCallOrder[0]);
    expect(syncApi.deleteDeviceData.mock.invocationCallOrder[0]).toBeLessThan(
      syncApi.ingest.mock.invocationCallOrder[0],
    );
    expect(Object.keys(manifest?.buckets ?? {})).toHaveLength(1);
    expect(Object.keys(manifest?.sessions ?? {})).toHaveLength(1);
    expect(manifest?.pendingResetDeviceId).toBeUndefined();
    expect(markSyncFailed).not.toHaveBeenCalled();
    expect(syncApi.release).toHaveBeenCalledOnce();
  });

  it("only deletes the current device even when the previous manifest belongs to another", async () => {
    rememberSnapshot();
    if (!manifest) throw new Error("fixture");
    manifest.scope.deviceId = "device-old";
    await runSync(config, { ...options, rebuild: true });
    expect(syncApi.deleteDeviceData).toHaveBeenCalledExactlyOnceWith(
      "device-current",
    );
  });

  it("rejects failed or incomplete parsers before changing the remote snapshot", async () => {
    rememberSnapshot();
    const previous = structuredClone(manifest);
    snapshot.failedSources = ["codex"];
    await expect(
      runSync(config, { ...options, rebuild: true }),
    ).rejects.toThrow("incomplete or failed parsers (codex)");
    expect(syncApi.deleteDeviceData).not.toHaveBeenCalled();
    expect(syncApi.fetchSettings).not.toHaveBeenCalled();
    expect(syncApi.ingest).not.toHaveBeenCalled();
    expect(manifest).toEqual(previous);
    expect(markSyncSucceeded).not.toHaveBeenCalled();
    expect(markSyncFailed).toHaveBeenCalled();
    expect(syncApi.release).toHaveBeenCalledOnce();
  });

  it("includes detailed failedSourceReasons in rebuild errors when available", async () => {
    rememberSnapshot();
    snapshot.failedSources = ["codex", "opencode"];
    (
      snapshot as typeof snapshot & {
        failedSourceReasons?: Record<string, string>;
      }
    ).failedSourceReasons = {
      codex: "1 unverified fork rollout(s) skipped (rollout-1.jsonl)",
      opencode: "database locked",
    };
    await expect(
      runSync(config, { ...options, rebuild: true }),
    ).rejects.toThrow(
      "Details: codex: 1 unverified fork rollout(s) skipped (rollout-1.jsonl); opencode: database locked.",
    );
  });

  it("continues syncing healthy parser results during normal sync", async () => {
    snapshot.failedSources = ["unavailable-tool"];
    expect(await runSync(config, options)).toEqual({ buckets: 1, sessions: 1 });
    expect(syncApi.deleteDeviceData).not.toHaveBeenCalled();
    expect(syncApi.ingest).toHaveBeenCalledOnce();
  });

  it("preserves previous manifest entries for failedSources without flagging pendingRebuildHint", async () => {
    const opencodeBucket: TokenBucket = { ...bucket(1), source: "opencode" };
    const opencodeSession: SessionMetadata = {
      ...session(1),
      source: "opencode",
      sessionHash: "opencode-session-1",
    };
    snapshot.buckets = [bucket(0), opencodeBucket];
    snapshot.sessions = [session(0), opencodeSession];
    rememberSnapshot();

    // Now opencode transiently fails, while codex has an updated bucket.
    const updatedCodexBucket: TokenBucket = {
      ...bucket(0),
      outputTokens: 99,
      totalTokens: 229,
    };
    snapshot = {
      buckets: [updatedCodexBucket],
      sessions: [session(0)],
      parserResults: [],
      failedSources: ["opencode"],
    };

    expect(await runSync(config, options)).toEqual({ buckets: 1, sessions: 0 });
    expect(markSyncSucceeded).toHaveBeenCalledWith("manual", {
      buckets: 1,
      sessions: 0,
    });
    // Manifest still contains both codex AND carried-forward opencode entries.
    expect(Object.keys(manifest?.buckets ?? {})).toHaveLength(2);
    expect(Object.keys(manifest?.sessions ?? {})).toHaveLength(2);

    // When opencode recovers with unchanged data, nothing needs re-uploading.
    syncApi.ingest.mockClear();
    snapshot = {
      buckets: [updatedCodexBucket, opencodeBucket],
      sessions: [session(0), opencodeSession],
      parserResults: [],
      failedSources: [],
    };
    expect(await runSync(config, options)).toEqual({ buckets: 0, sessions: 0 });
    expect(syncApi.ingest).not.toHaveBeenCalled();
  });

  it("fails instead of marking succeeded when scan is empty and failedSources is non-empty", async () => {
    snapshot = {
      buckets: [],
      sessions: [],
      parserResults: [],
      failedSources: ["claude-code"],
    };
    await expect(runSync(config, options)).rejects.toThrow(
      "parsers failed (claude-code)",
    );
    expect(markSyncSucceeded).not.toHaveBeenCalled();
    expect(markSyncFailed).toHaveBeenCalledWith(
      "manual",
      expect.stringContaining("claude-code"),
      "error",
    );
  });

  it("rejects an empty rebuild scan without updating the manifest or remote history", async () => {
    rememberSnapshot();
    const previous = structuredClone(manifest);
    snapshot = {
      buckets: [],
      sessions: [],
      parserResults: [],
      failedSources: [],
    };
    await expect(
      runSync(config, { ...options, rebuild: true }),
    ).rejects.toThrow("empty scan");
    expect(syncApi.deleteDeviceData).not.toHaveBeenCalled();
    expect(saveUploadManifest).not.toHaveBeenCalled();
    expect(manifest).toEqual(previous);
    expect(markSyncSucceeded).not.toHaveBeenCalled();
  });

  it("requires valid settings before deleting remote data", async () => {
    syncApi.fetchSettings.mockResolvedValue(null);
    await expect(
      runSync(config, { ...options, rebuild: true }),
    ).rejects.toThrow("Could not fetch usage settings");
    expect(syncApi.deleteDeviceData).not.toHaveBeenCalled();
    expect(saveUploadManifest).not.toHaveBeenCalled();
  });

  it("validates every upload batch before deleting or invalidating the old snapshot", async () => {
    rememberSnapshot();
    const previous = structuredClone(manifest);
    syncApi.fetchSettings.mockResolvedValue({
      ...settings,
      projectMode: "raw",
    });
    snapshot.buckets = Array.from({ length: 101 }, (_, index) => bucket(index));
    snapshot.buckets[100].project = "x".repeat(MAX_INGEST_PAYLOAD_BYTES);
    await expect(
      runSync(config, { ...options, rebuild: true }),
    ).rejects.toThrow("single usage record exceeds");
    expect(syncApi.deleteDeviceData).not.toHaveBeenCalled();
    expect(syncApi.ingest).not.toHaveBeenCalled();
    expect(saveUploadManifest).not.toHaveBeenCalled();
    expect(manifest).toEqual(previous);
    expect(markSyncSucceeded).not.toHaveBeenCalled();
  });

  it("does not delete anything when the recovery manifest cannot be saved", async () => {
    rememberSnapshot();
    const previous = structuredClone(manifest);
    vi.mocked(saveUploadManifest).mockImplementation(() => {
      throw new Error("disk full");
    });
    await expect(
      runSync(config, { ...options, rebuild: true }),
    ).rejects.toThrow("disk full");
    expect(syncApi.deleteDeviceData).not.toHaveBeenCalled();
    expect(syncApi.ingest).not.toHaveBeenCalled();
    expect(manifest).toEqual(previous);
    expect(markSyncSucceeded).not.toHaveBeenCalled();
  });

  it("persists pendingResetDeviceId on failed rebuild deletion and retries delete on next normal sync", async () => {
    rememberSnapshot();
    syncApi.deleteDeviceData.mockRejectedValueOnce(new Error("delete timeout"));
    await expect(
      runSync(config, { ...options, rebuild: true }),
    ).rejects.toThrow("delete timeout");
    expect(syncApi.ingest).not.toHaveBeenCalled();
    expect(manifest).toMatchObject({
      buckets: {},
      sessions: {},
      pendingResetDeviceId: config.deviceId,
    });
    expect(markSyncSucceeded).not.toHaveBeenCalled();
    expect(markSyncFailed).toHaveBeenCalledWith(
      "manual",
      expect.stringContaining("Rebuild did not finish"),
      "error",
    );

    // Subsequent plain `tokenarena sync` retries remote deletion before uploading!
    expect(await runSync(config, options)).toEqual({ buckets: 1, sessions: 1 });
    expect(syncApi.deleteDeviceData).toHaveBeenCalledTimes(2);
    expect(syncApi.deleteDeviceData).toHaveBeenLastCalledWith(config.deviceId);
    expect(manifest?.pendingResetDeviceId).toBeUndefined();
    expect(Object.keys(manifest?.buckets ?? {})).toHaveLength(1);
    expect(markSyncSucceeded).toHaveBeenCalledWith(
      "manual",
      { buckets: 1, sessions: 1 },
      { rebuild: true },
    );
  });

  it("checkpoints completed batches incrementally so a retry resumes instead of restarting from batch 1", async () => {
    snapshot.sessions = Array.from(
      { length: UPLOAD_SESSION_BATCH_SIZE + 1 },
      (_, index) => session(index),
    );
    rememberSnapshot();
    syncApi.ingest
      .mockResolvedValueOnce({
        ingested: 1,
        sessions: UPLOAD_SESSION_BATCH_SIZE,
      })
      .mockRejectedValueOnce(new Error("upload failed"));
    await expect(
      runSync(config, { ...options, rebuild: true, batchDelayMs: 0 }),
    ).rejects.toThrow("upload failed");
    // Batch 0 (1 bucket + UPLOAD_SESSION_BATCH_SIZE sessions) was checkpointed and pendingResetDeviceId cleared.
    expect(manifest?.pendingResetDeviceId).toBeUndefined();
    expect(Object.keys(manifest?.buckets ?? {})).toHaveLength(1);
    expect(Object.keys(manifest?.sessions ?? {})).toHaveLength(
      UPLOAD_SESSION_BATCH_SIZE,
    );
    expect(markSyncSucceeded).not.toHaveBeenCalled();
    expect(markSyncFailed).toHaveBeenCalledWith(
      "manual",
      expect.stringContaining("Rebuild did not finish"),
      "error",
    );

    // Retry with normal sync uploads ONLY the remaining 1 session without deleting again!
    syncApi.ingest.mockClear();
    syncApi.deleteDeviceData.mockClear();
    expect(await runSync(config, { ...options, batchDelayMs: 0 })).toEqual({
      buckets: 0,
      sessions: 1,
    });
    expect(syncApi.deleteDeviceData).not.toHaveBeenCalled();
    expect(syncApi.ingest.mock.calls.map((call) => call[2].length)).toEqual([
      1,
    ]);
    expect(Object.keys(manifest?.sessions ?? {})).toHaveLength(
      UPLOAD_SESSION_BATCH_SIZE + 1,
    );
    expect(markSyncSucceeded).toHaveBeenCalledOnce();
  });

  it("filters out-of-range timestamps, strips NUL bytes, and caps modelUsages to 100 before batching", async () => {
    snapshot.buckets = [
      {
        ...bucket(0),
        model: "gpt\u0000-5.4",
        project: "proj\u0000-clean",
      },
      {
        ...bucket(1),
        bucketStart: "1970-01-01T00:00:00.000Z",
      },
      {
        ...bucket(2),
        bucketStart: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      },
    ];
    const manyModels = Array.from({ length: 105 }, (_, i) => ({
      model: `model-${i}\u0000`,
      inputTokens: 10,
      outputTokens: 5,
      reasoningTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 15,
    }));
    snapshot.sessions = [
      {
        ...session(0),
        primaryModel: "model-0\u0000",
        modelUsages: manyModels,
      },
      {
        ...session(1),
        firstMessageAt: "2019-12-31T23:59:59.000Z",
        lastMessageAt: "2026-07-10T03:01:00.000Z",
      },
    ];

    expect(await runSync(config, options)).toEqual({ buckets: 1, sessions: 1 });
    const [uploadedBuckets, uploadedSessions] =
      syncApi.ingest.mock.calls[0].slice(1, 3) as [
        UploadTokenBucket[],
        UploadSessionMetadata[],
      ];
    expect(uploadedBuckets).toHaveLength(1);
    expect(uploadedBuckets[0].model).toBe("gpt-5.4");
    expect(uploadedSessions).toHaveLength(1);
    expect(uploadedSessions[0].primaryModel).toBe("model-0");
    expect(uploadedSessions[0].modelUsages).toHaveLength(100);
    expect(uploadedSessions[0].modelUsages[99]).toEqual({
      model: "other",
      inputTokens: 60,
      outputTokens: 30,
      reasoningTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 90,
    });
  });

  it("does not clobber active status.json when lock acquisition is skipped", async () => {
    vi.mocked(tryAcquireSyncLock).mockReturnValueOnce(null);

    const result = await runSync(config, options);

    expect(result).toEqual({ buckets: 0, sessions: 0, skipped: "locked" });
    expect(markSyncFailed).not.toHaveBeenCalled();
  });

  it("writes a trailing newline after progress bar on session-only syncs", async () => {
    snapshot.buckets = [];
    snapshot.sessions = [session(0)];
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    try {
      await runSync(config, { quiet: false, throws: true });
      expect(writeSpy).toHaveBeenCalledWith("\n");
    } finally {
      writeSpy.mockRestore();
    }
  });

  it("uploads slices sequentially with pacing and syncs achievements only on the final batch", async () => {
    snapshot.buckets = Array.from(
      { length: UPLOAD_BUCKET_BATCH_SIZE * 3 + 10 },
      (_, index) => bucket(index),
    );
    snapshot.sessions = [];

    let inFlight = 0;
    let peakInFlight = 0;
    const syncFlags: Array<boolean | undefined> = [];
    const batchStarts: number[] = [];

    syncApi.ingest.mockImplementation(
      async (_device, batch, _sessions, _onProgress, ingestOpts) => {
        batchStarts.push(Date.now());
        syncFlags.push(ingestOpts?.syncAchievements);
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return { ingested: batch.length, sessions: 0 };
      },
    );

    const result = await runSync(config, { ...options, batchDelayMs: 15 });

    expect(result).toEqual({
      buckets: UPLOAD_BUCKET_BATCH_SIZE * 3 + 10,
      sessions: 0,
    });
    expect(syncApi.ingest).toHaveBeenCalledTimes(4);
    expect(peakInFlight).toBe(1);
    expect(syncFlags).toEqual([false, false, false, true]);
    // At least 3 inter-batch pacing gaps elapsed across 4 sequential batches.
    expect(batchStarts[3] - batchStarts[0]).toBeGreaterThanOrEqual(30);
  });

  it("overlaps fetchSettings with runAllParsers on normal syncs", async () => {
    let settingsStartedBeforeParsersFinished = false;
    let releaseParsers: () => void = () => {};
    const parsersGate = new Promise<void>((resolve) => {
      releaseParsers = resolve;
    });

    vi.mocked(runAllParsers).mockImplementationOnce(async () => {
      await parsersGate;
      return snapshot;
    });
    syncApi.fetchSettings.mockImplementationOnce(async () => {
      settingsStartedBeforeParsersFinished = true;
      releaseParsers();
      return settings;
    });

    const result = await runSync(config, options);

    expect(result).toEqual({ buckets: 1, sessions: 1 });
    expect(settingsStartedBeforeParsersFinished).toBe(true);
  });

  it("aborts prefetched settings when the local scan is empty", async () => {
    let observedSignal: AbortSignal | undefined;
    snapshot.buckets = [];
    snapshot.sessions = [];
    syncApi.fetchSettings.mockImplementationOnce(
      async (signal?: AbortSignal) => {
        observedSignal = signal;
        return null;
      },
    );

    const result = await runSync(config, options);

    expect(result).toEqual({ buckets: 0, sessions: 0 });
    expect(observedSignal?.aborted).toBe(true);
  });

  it("stops subsequent slices on UNAUTHORIZED and preserves Error.cause", async () => {
    snapshot.buckets = Array.from(
      { length: UPLOAD_BUCKET_BATCH_SIZE * 3 + 10 },
      (_, index) => bucket(index),
    );
    snapshot.sessions = [];

    syncApi.ingest.mockRejectedValueOnce(new Error("UNAUTHORIZED"));

    const thrown = await runSync(config, {
      ...options,
      batchDelayMs: 0,
    }).catch((err: Error) => err);
    expect(syncApi.ingest).toHaveBeenCalledOnce();
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("Invalid API key");
    expect((thrown as Error & { cause?: Error }).cause?.message).toBe(
      "UNAUTHORIZED",
    );
    expect(markSyncFailed).toHaveBeenCalledWith(
      "manual",
      "Invalid API key. Run `tokenarena init` to reconfigure.",
      "auth_error",
    );
  });
});
