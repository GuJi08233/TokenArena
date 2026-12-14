import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerResponse } from "./index";

const mocks = vi.hoisted(() => ({
  ensureParsersRegistered: vi.fn(),
  detectInstalledTools: vi.fn(() => [{ id: "codex", name: "Codex CLI" }]),
  getAllTools: vi.fn(() => [
    { id: "codex", name: "Codex CLI", dataDir: "/tmp/codex" },
    { id: "cursor", name: "Cursor", dataDir: "/tmp/cursor" },
  ]),
  runAllParsers: vi.fn(async () => ({
    buckets: [],
    sessions: [],
    entries: [],
    parserResults: [],
    failedSources: [],
  })),
  writeDesktopAnalyticsDb: vi.fn(async () => ({
    generatedAt: "2026-12-05T10:00:00.000Z",
    todayTokens: 0,
    totalTokens: 0,
    totalRequests: 0,
    detectedToolsCount: 1,
    totalToolsCount: 2,
    failedSources: [],
    dbPath: "/tmp/desktop-analytics.sqlite",
  })),
  loadConfig: vi.fn(() => null as { apiKey: string; apiUrl: string } | null),
  loadSyncState: vi.fn(() => ({ status: "idle" })),
  runSync: vi.fn(
    async (
      _cfg?: unknown,
      _opts?: {
        captureEntries?: boolean;
        onParsed?: (parsed: {
          buckets: unknown[];
          sessions: unknown[];
          entries?: unknown[];
          parserResults: unknown[];
          failedSources?: string[];
        }) => void;
        onEvent?: (event: { type: "stage"; stage: "scanning" }) => void;
      },
    ) => ({ buckets: 2, sessions: 1 }),
  ),
  fetchSettings: vi.fn(async () => ({
    schemaVersion: 2,
    projectMode: "hashed",
    projectHashSalt: "salt",
    timezone: "Asia/Shanghai",
  })),
}));

vi.mock("../services/register-parsers", () => ({
  ensureParsersRegistered: mocks.ensureParsersRegistered,
}));
vi.mock("../parsers/registry", () => ({
  detectInstalledTools: mocks.detectInstalledTools,
  getAllTools: mocks.getAllTools,
}));
vi.mock("../services/parser-service", () => ({
  runAllParsers: mocks.runAllParsers,
}));
vi.mock("./analytics-db", () => ({
  writeDesktopAnalyticsDb: mocks.writeDesktopAnalyticsDb,
}));
vi.mock("../infrastructure/config/manager", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../infrastructure/config/manager")
  >()),
  loadConfig: mocks.loadConfig,
}));
vi.mock("../infrastructure/runtime/state", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infrastructure/runtime/state")>()),
  loadSyncState: mocks.loadSyncState,
}));
vi.mock("../services/sync-service", () => ({
  runSync: mocks.runSync,
}));
vi.mock("../infrastructure/api/client", () => ({
  ApiClient: vi.fn(function MockApiClient() {
    return {
      fetchSettings: mocks.fetchSettings,
    };
  }),
}));

describe("worker/index", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("handles tools command", async () => {
    const { runWorkerCommand } = await import("./index");
    const lines: WorkerResponse[] = [];
    const code = await runWorkerCommand(["tools"], {
      emit: (line) => lines.push(line),
    });

    expect(code).toBe(0);
    expect(mocks.ensureParsersRegistered).toHaveBeenCalledOnce();
    expect(lines).toEqual([
      {
        type: "result",
        ok: true,
        data: {
          tools: [
            { id: "codex", name: "Codex CLI", detected: true },
            { id: "cursor", name: "Cursor", detected: false },
          ],
        },
      },
    ]);
  });

  it("handles scan command", async () => {
    const { runWorkerCommand } = await import("./index");
    const lines: WorkerResponse[] = [];
    const code = await runWorkerCommand(["scan"], {
      emit: (line) => lines.push(line),
    });

    expect(code).toBe(0);
    expect(mocks.runAllParsers).toHaveBeenCalledWith({ captureEntries: true });
    expect(mocks.writeDesktopAnalyticsDb).toHaveBeenCalledOnce();
    expect(lines).toHaveLength(1);
    const first = lines[0];
    expect(first?.type).toBe("result");
    if (first?.type === "result" && first.ok) {
      expect(first.data).toMatchObject({
        todayTokens: 0,
        detectedToolsCount: 1,
        totalToolsCount: 2,
      });
    }
  });

  it("returns not_configured for sync without API key", async () => {
    const { runWorkerCommand } = await import("./index");
    const lines: WorkerResponse[] = [];
    const code = await runWorkerCommand(["sync"], {
      emit: (line) => lines.push(line),
    });

    expect(code).toBe(1);
    expect(lines[0]).toMatchObject({
      type: "result",
      ok: false,
      code: "not_configured",
    });
  });

  it("runs sync with desktop source and streams progress events", async () => {
    mocks.loadConfig.mockReturnValue({
      apiKey: "ta_test_123",
      apiUrl: "https://token.yishiguji.com",
    });
    mocks.runSync.mockImplementation(async (_cfg, opts) => {
      opts?.onEvent?.({ type: "stage", stage: "scanning" });
      return { buckets: 3, sessions: 1 };
    });

    const { runWorkerCommand } = await import("./index");
    const lines: WorkerResponse[] = [];
    const code = await runWorkerCommand(["sync", "--rebuild"], {
      emit: (line) => lines.push(line),
    });

    expect(code).toBe(0);
    expect(mocks.runSync).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: "ta_test_123" }),
      expect.objectContaining({
        quiet: true,
        source: "desktop",
        throws: true,
        rebuild: true,
        captureEntries: true,
      }),
    );
    expect(lines[0]).toEqual({
      type: "event",
      event: { type: "stage", stage: "scanning" },
    });
    expect(lines[1]).toMatchObject({
      type: "result",
      ok: true,
      data: {
        result: { buckets: 3, sessions: 1 },
      },
    });
  });

  it("writes local analytics DB during sync and includes analytics summary in result", async () => {
    mocks.loadConfig.mockReturnValue({
      apiKey: "ta_test_123",
      apiUrl: "https://token.yishiguji.com",
    });
    mocks.writeDesktopAnalyticsDb.mockResolvedValueOnce({
      generatedAt: "2026-12-05T16:38:00.000Z",
      todayTokens: 987654,
      totalTokens: 987654,
      totalRequests: 12,
      detectedToolsCount: 1,
      totalToolsCount: 2,
      failedSources: [],
      dbPath: "/tmp/desktop-analytics.sqlite",
    });
    mocks.runSync.mockImplementation(async (_cfg, opts) => {
      opts?.onParsed?.({
        buckets: [],
        sessions: [],
        entries: [],
        parserResults: [],
        failedSources: [],
      });
      return { buckets: 2, sessions: 1 };
    });

    const { runWorkerCommand } = await import("./index");
    const lines: WorkerResponse[] = [];
    const code = await runWorkerCommand(["sync"], {
      emit: (line) => lines.push(line),
    });

    expect(code).toBe(0);
    expect(mocks.writeDesktopAnalyticsDb).toHaveBeenCalledOnce();
    expect(lines[0]).toMatchObject({
      type: "result",
      ok: true,
      data: {
        result: { buckets: 2, sessions: 1 },
        analytics: {
          generatedAt: "2026-12-05T16:38:00.000Z",
          todayTokens: 987654,
        },
      },
    });
  });

  it("still updates local analytics DB if cloud upload fails after local parsing", async () => {
    mocks.loadConfig.mockReturnValue({
      apiKey: "ta_test_123",
      apiUrl: "https://token.yishiguji.com",
    });
    mocks.runSync.mockImplementation(async (_cfg, opts) => {
      opts?.onParsed?.({
        buckets: [],
        sessions: [],
        entries: [],
        parserResults: [],
        failedSources: [],
      });
      throw new Error("network timeout");
    });

    const { runWorkerCommand } = await import("./index");
    const lines: WorkerResponse[] = [];
    const code = await runWorkerCommand(["sync"], {
      emit: (line) => lines.push(line),
    });

    expect(code).toBe(1);
    expect(mocks.writeDesktopAnalyticsDb).toHaveBeenCalledOnce();
    expect(lines[0]).toMatchObject({
      type: "result",
      ok: false,
      error: "network timeout",
    });
  });

  it("verifies API key from stdin without CLI args", async () => {
    const { runWorkerCommand } = await import("./index");
    const lines: WorkerResponse[] = [];
    const code = await runWorkerCommand(["verify"], {
      emit: (line) => lines.push(line),
      readStdin: async () =>
        JSON.stringify({
          apiKey: "ta_valid_key",
          apiUrl: "https://token.yishiguji.com",
        }),
    });

    expect(code).toBe(0);
    expect(lines[0]).toMatchObject({
      type: "result",
      ok: true,
      data: {
        valid: true,
      },
    });
  });

  it("rejects invalid verify key format", async () => {
    const { runWorkerCommand } = await import("./index");
    const lines: WorkerResponse[] = [];
    const code = await runWorkerCommand(["verify"], {
      emit: (line) => lines.push(line),
      readStdin: async () => JSON.stringify({ apiKey: "bad_key" }),
    });

    expect(code).toBe(1);
    expect(lines[0]).toMatchObject({
      type: "result",
      ok: false,
      code: "invalid_key",
    });
  });

  it.each([
    "null",
    "123",
    '"hello"',
    "[1, 2]",
    JSON.stringify({ apiKey: 123 }),
  ])("rejects non-object or mistyped verify input %s with invalid_input", async (payload) => {
    const { runWorkerCommand } = await import("./index");
    const lines: WorkerResponse[] = [];
    const code = await runWorkerCommand(["verify"], {
      emit: (line) => lines.push(line),
      readStdin: async () => payload,
    });

    expect(code).toBe(1);
    expect(lines[0]).toMatchObject({
      type: "result",
      ok: false,
      code: "invalid_input",
    });
  });
});
