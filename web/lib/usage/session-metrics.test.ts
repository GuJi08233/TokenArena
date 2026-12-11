import { describe, expect, it } from "vitest";
import {
  computeDailyCappedActiveSeconds,
  computeMergedActiveSeconds,
  dedupeCrossDeviceBuckets,
  dedupeCrossDeviceSessions,
  MAX_DAILY_ACTIVE_SECONDS,
} from "./session-metrics";

describe("dedupeCrossDeviceSessions", () => {
  it("collapses duplicate (source, sessionHash) rows across devices keeping the richest copy", () => {
    const result = dedupeCrossDeviceSessions([
      {
        source: "opencode",
        sessionHash: "hash-1",
        activeSeconds: 100,
        totalTokens: BigInt(1_000),
        messageCount: 5,
      },
      {
        source: "opencode",
        sessionHash: "hash-1",
        activeSeconds: 240,
        totalTokens: BigInt(5_000),
        messageCount: 12,
      },
      {
        source: "codex",
        sessionHash: "hash-1",
        activeSeconds: 60,
        totalTokens: BigInt(500),
        messageCount: 3,
      },
    ]);

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      source: "opencode",
      sessionHash: "hash-1",
      activeSeconds: 240,
      totalTokens: BigInt(5_000),
    });
    expect(result[1]).toMatchObject({
      source: "codex",
      sessionHash: "hash-1",
      activeSeconds: 60,
    });
  });

  it("preserves rows missing source or sessionHash without collapsing them", () => {
    const result = dedupeCrossDeviceSessions([
      { activeSeconds: 10 },
      { activeSeconds: 20 },
    ]);

    expect(result).toHaveLength(2);
  });
});

describe("dedupeCrossDeviceBuckets", () => {
  it("collapses exact cross-device bucket duplicates while preserving distinct concurrent work", () => {
    const start = new Date("2026-12-09T05:30:00.000Z");
    const result = dedupeCrossDeviceBuckets([
      {
        deviceId: "localhost-old",
        source: "dsh",
        model: "gpt-6-luna",
        bucketStart: start,
        inputTokens: BigInt(396),
        outputTokens: BigInt(12_932),
        reasoningTokens: BigInt(0),
        cachedTokens: BigInt(80_223_194),
        cacheCreationTokens: BigInt(60_879),
        totalTokens: BigInt(80_297_401),
      },
      // Exact duplicate re-uploaded from a rebuilt localhost container.
      {
        deviceId: "localhost-new",
        source: "dsh",
        model: "gpt-6-luna",
        bucketStart: start,
        inputTokens: BigInt(396),
        outputTokens: BigInt(12_932),
        reasoningTokens: BigInt(0),
        cachedTokens: BigInt(80_223_194),
        cacheCreationTokens: BigInt(60_879),
        totalTokens: BigInt(80_297_401),
      },
      // Separate real device working concurrently in the same 30m slot.
      {
        deviceId: "aventurine",
        source: "dsh",
        model: "gpt-6-luna",
        bucketStart: start,
        inputTokens: BigInt(12_400),
        outputTokens: BigInt(9_120),
        reasoningTokens: BigInt(0),
        cachedTokens: BigInt(45_000_000),
        cacheCreationTokens: BigInt(120_000),
        totalTokens: BigInt(45_141_520),
      },
    ]);

    expect(result).toHaveLength(2);
    expect(result.map((b) => b.deviceId)).toEqual([
      "localhost-old",
      "aventurine",
    ]);
  });

  it("preserves multiple identical-count rows from the same device (distinct projects) while dropping cross-device clones", () => {
    const start = new Date("2026-12-09T06:00:00.000Z");
    const sameDeviceRow = {
      deviceId: "dev-a",
      source: "codex",
      model: "gpt-5",
      bucketStart: start,
      inputTokens: BigInt(100),
      outputTokens: BigInt(50),
      reasoningTokens: BigInt(0),
      cachedTokens: BigInt(0),
      cacheCreationTokens: BigInt(0),
      totalTokens: BigInt(150),
    };

    const result = dedupeCrossDeviceBuckets([
      sameDeviceRow,
      { ...sameDeviceRow },
      { ...sameDeviceRow, deviceId: "dev-b" },
    ]);

    expect(result).toHaveLength(2);
    expect(result.every((b) => b.deviceId === "dev-a")).toBe(true);
  });

  it("preserves rows missing deviceId, source, or model untouched", () => {
    const start = new Date("2026-12-09T06:00:00.000Z");
    const result = dedupeCrossDeviceBuckets([
      {
        bucketStart: start,
        inputTokens: BigInt(100),
        outputTokens: BigInt(50),
        cachedTokens: BigInt(0),
        totalTokens: BigInt(150),
      },
      {
        bucketStart: start,
        inputTokens: BigInt(100),
        outputTokens: BigInt(50),
        cachedTokens: BigInt(0),
        totalTokens: BigInt(150),
      },
    ]);

    expect(result).toHaveLength(2);
  });
});

describe("computeMergedActiveSeconds", () => {
  it("preserves exact activeSeconds for sequential non-overlapping sessions", () => {
    const total = computeMergedActiveSeconds([
      {
        firstMessageAt: new Date("2026-12-07T02:00:00.000Z"),
        lastMessageAt: new Date("2026-12-07T02:30:00.000Z"),
        activeSeconds: 600,
      },
      {
        firstMessageAt: new Date("2026-12-07T06:00:00.000Z"),
        lastMessageAt: new Date("2026-12-07T06:30:00.000Z"),
        activeSeconds: 900,
      },
    ]);

    expect(total).toBe(1500);
  });

  it("merges overlapping concurrent sessions so 5 parallel agents in 1 hour count as at most 1 hour", () => {
    const sessions = Array.from({ length: 5 }, () => ({
      firstMessageAt: new Date("2026-12-07T02:00:00.000Z"),
      lastMessageAt: new Date("2026-12-07T03:00:00.000Z"),
      activeSeconds: 3000,
    }));

    expect(computeMergedActiveSeconds(sessions)).toBe(3600);
  });

  it("caps daily merged activeSeconds at 24 hours (86400s)", () => {
    const { totalSeconds, byDay } = computeDailyCappedActiveSeconds(
      [
        {
          firstMessageAt: new Date("2026-12-07T00:00:00.000Z"),
          lastMessageAt: new Date("2026-12-09T00:00:00.000Z"),
          activeSeconds: 120_000,
        },
      ],
      () => "2026-12-07",
    );

    expect(totalSeconds).toBe(MAX_DAILY_ACTIVE_SECONDS);
    expect(byDay.get("2026-12-07")).toBe(MAX_DAILY_ACTIVE_SECONDS);
  });
});
