import { describe, expect, it } from "vitest";

import { aggregateToBuckets, roundToHalfHour } from "./aggregator";

describe("roundToHalfHour", () => {
  it("uses pure UTC 30-minute floor across DST fall-back ambiguous hours", () => {
    // 2026-11-01 in America/New_York falls back from 01:59 EDT (05:59Z) to 01:00 EST (06:00Z).
    const firstAmbiguousHour = new Date("2026-11-01T05:15:42.123Z");
    const secondAmbiguousHour = new Date("2026-11-01T06:15:42.123Z");
    const secondHalfHour = new Date("2026-11-01T06:45:10.999Z");

    expect(roundToHalfHour(firstAmbiguousHour).toISOString()).toBe(
      "2026-11-01T05:00:00.000Z",
    );
    expect(roundToHalfHour(secondAmbiguousHour).toISOString()).toBe(
      "2026-11-01T06:00:00.000Z",
    );
    expect(roundToHalfHour(secondHalfHour).toISOString()).toBe(
      "2026-11-01T06:30:00.000Z",
    );
  });

  it("returns Invalid Date for invalid input dates", () => {
    expect(
      Number.isNaN(roundToHalfHour(new Date("not-a-date")).getTime()),
    ).toBe(true);
  });
});

describe("aggregateToBuckets", () => {
  it("counts cache writes separately and rejects invalid write counts", () => {
    const entry = {
      source: "claude-code",
      model: "claude-sonnet-4",
      project: "cache-test",
      timestamp: new Date("2026-09-21T10:00:00Z"),
      inputTokens: 100,
      outputTokens: 50,
      reasoningTokens: 0,
      cachedTokens: 200,
      cacheCreationTokens: 30,
    };
    const [bucket] = aggregateToBuckets([
      entry,
      { ...entry, cacheCreationTokens: -1 },
      { ...entry, cacheCreationTokens: Number.NaN },
    ]);
    expect(bucket).toMatchObject({
      inputTokens: 100,
      cachedTokens: 200,
      cacheCreationTokens: 30,
      totalTokens: 380,
    });
  });
  it("includes cached and reasoning tokens in totalTokens", () => {
    const [bucket] = aggregateToBuckets([
      {
        source: "codex",
        model: "gpt-5.4",
        project: "tokenarena",
        timestamp: new Date("2026-03-26T10:00:00.000Z"),
        inputTokens: 100,
        outputTokens: 60,
        cachedTokens: 25,
        cacheCreationTokens: 0,
        reasoningTokens: 10,
      },
    ]);

    expect(bucket.outputTokens).toBe(60);
    expect(bucket.reasoningTokens).toBe(10);
    expect(bucket.totalTokens).toBe(195);
  });

  it("skips malformed entries with negative token counts", () => {
    const [bucket] = aggregateToBuckets([
      {
        source: "codex",
        model: "gpt-5.4",
        project: "tokenarena",
        timestamp: new Date("2026-03-26T10:00:00.000Z"),
        inputTokens: 100,
        outputTokens: 60,
        cachedTokens: 25,
        cacheCreationTokens: 0,
        reasoningTokens: 10,
      },
      {
        source: "codex",
        model: "gpt-5.4",
        project: "tokenarena",
        timestamp: new Date("2026-03-26T10:00:10.000Z"),
        inputTokens: -90,
        outputTokens: 40,
        cachedTokens: 120,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
      },
    ]);

    expect(bucket.inputTokens).toBe(100);
    expect(bucket.outputTokens).toBe(60);
    expect(bucket.cachedTokens).toBe(25);
    expect(bucket.reasoningTokens).toBe(10);
    expect(bucket.totalTokens).toBe(195);
  });

  it("skips entries with Invalid Date timestamps instead of throwing", () => {
    const buckets = aggregateToBuckets([
      {
        source: "codex",
        model: "gpt-5.4",
        project: "tokenarena",
        timestamp: new Date("invalid"),
        inputTokens: 999,
        outputTokens: 100,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
      },
      {
        source: "codex",
        model: "gpt-5.4",
        project: "tokenarena",
        timestamp: new Date("2026-11-01T06:15:00.000Z"),
        inputTokens: 50,
        outputTokens: 25,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
      },
    ]);

    expect(buckets).toHaveLength(1);
    expect(buckets[0].bucketStart).toBe("2026-11-01T06:00:00.000Z");
    expect(buckets[0].totalTokens).toBe(75);
  });
});
