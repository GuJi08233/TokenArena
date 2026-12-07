import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../infrastructure/config/manager", () => ({
  loadConfig: vi.fn(),
}));

vi.mock("../infrastructure/ui/prompts", () => ({
  isInteractiveTerminal: vi.fn(() => false),
  promptConfirm: vi.fn(),
}));

vi.mock("../services/sync-service", () => ({
  runSync: vi.fn(),
}));

vi.mock("./init", () => ({
  runInit: vi.fn(),
}));

vi.mock("../utils/logger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/logger")>();
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      log: vi.fn(),
      setLevel: vi.fn(),
    },
  };
});

import { loadConfig } from "../infrastructure/config/manager";
import { runSync } from "../services/sync-service";
import { logger } from "../utils/logger";
import {
  DEFAULT_SYNC_INTERVAL_MS,
  getDaemonExitCode,
  MAX_SYNC_INTERVAL_MS,
  MIN_SYNC_INTERVAL_MS,
  normalizeSyncInterval,
  runDaemon,
} from "./daemon";

describe("daemon", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("getDaemonExitCode", () => {
    it("returns 0 for service mode", () => {
      expect(getDaemonExitCode({ service: true })).toBe(0);
    });

    it("returns 1 for non-service mode", () => {
      expect(getDaemonExitCode()).toBe(1);
    });
  });

  describe("normalizeSyncInterval", () => {
    it("clamps below minimum and above maximum and falls back to default", () => {
      expect(normalizeSyncInterval(undefined)).toBe(DEFAULT_SYNC_INTERVAL_MS);
      expect(normalizeSyncInterval(Number.NaN)).toBe(DEFAULT_SYNC_INTERVAL_MS);
      expect(normalizeSyncInterval(10)).toBe(MIN_SYNC_INTERVAL_MS);
      expect(normalizeSyncInterval(MAX_SYNC_INTERVAL_MS + 1000)).toBe(
        MAX_SYNC_INTERVAL_MS,
      );
      expect(normalizeSyncInterval(120_500.9)).toBe(120_500);
    });
  });

  describe("runDaemon", () => {
    it("exits when no config and non-interactive", async () => {
      vi.mocked(loadConfig).mockReturnValue(null);
      const mockExit = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("exit");
      });
      await expect(runDaemon()).rejects.toThrow("exit");
      expect(mockExit).toHaveBeenCalledWith(1);
      mockExit.mockRestore();
    });

    it("exits with correct code for service mode when no config", async () => {
      vi.mocked(loadConfig).mockReturnValue(null);
      const mockExit = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("exit");
      });
      await expect(runDaemon({ service: true })).rejects.toThrow("exit");
      expect(mockExit).toHaveBeenCalledWith(0);
      mockExit.mockRestore();
    });

    it("exits on UNAUTHORIZED error", async () => {
      vi.mocked(loadConfig).mockReturnValue({
        apiKey: "ta_test",
        apiUrl: "https://example.com",
        logLevel: "debug",
      });
      vi.mocked(runSync).mockRejectedValue(new Error("UNAUTHORIZED"));
      const mockExit = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("exit");
      });
      try {
        await expect(runDaemon({ interval: 999999999 })).rejects.toThrow(
          "exit",
        );
        expect(mockExit).toHaveBeenCalledWith(1);
        expect(logger.setLevel).toHaveBeenCalledWith("debug");
      } finally {
        mockExit.mockRestore();
      }
    });

    it("continues on non-UNAUTHORIZED sync errors", async () => {
      vi.useFakeTimers();
      vi.mocked(loadConfig).mockReturnValue({
        apiKey: "ta_test",
        apiUrl: "https://example.com",
      });
      let callCount = 0;
      vi.mocked(runSync).mockImplementation(async () => {
        callCount++;
        if (callCount === 1) throw new Error("network error");
        throw new Error("UNAUTHORIZED");
      });
      const mockExit = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("exit");
      });
      try {
        const daemonPromise = runDaemon({ interval: 10 });
        const assertion = expect(daemonPromise).rejects.toThrow("exit");
        // Interval below MIN_SYNC_INTERVAL_MS is clamped, so 10ms should not trigger a second run.
        await vi.advanceTimersByTimeAsync(10);
        expect(runSync).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(MIN_SYNC_INTERVAL_MS);
        await assertion;
        expect(runSync).toHaveBeenCalledTimes(2);
      } finally {
        mockExit.mockRestore();
        vi.useRealTimers();
      }
    });

    it("stops cleanly on SIGINT while waiting for next sync", async () => {
      vi.useFakeTimers();
      vi.mocked(loadConfig).mockReturnValue({
        apiKey: "ta_test",
        apiUrl: "https://example.com",
      });
      vi.mocked(runSync).mockResolvedValue({ buckets: 0, sessions: 0 });
      try {
        const daemonPromise = runDaemon({ interval: MIN_SYNC_INTERVAL_MS });
        await vi.advanceTimersByTimeAsync(100);
        expect(runSync).toHaveBeenCalledTimes(1);
        process.emit("SIGINT", "SIGINT");
        await daemonPromise;
        expect(runSync).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
