import { describe, expect, it } from "vitest";
import {
  enrichTrendPointsWithHitRate,
  hitRateAxisFloor,
} from "./trend-chart-utils";

describe("trend-chart-utils", () => {
  it("computes cc-switch style dynamic Y-axis floor for cache hit rates", () => {
    expect(hitRateAxisFloor([])).toBe(0);
    expect(hitRateAxisFloor([null, null])).toBe(0);
    expect(hitRateAxisFloor([0.96, 0.98, 0.99])).toBe(0.9);
    expect(hitRateAxisFloor([0.95, 0.97])).toBe(0.9);
    expect(hitRateAxisFloor([0.82, 0.91])).toBe(0.7);
    expect(hitRateAxisFloor([0.3, 0.95])).toBe(0);
    expect(hitRateAxisFloor([0.99, null])).toBe(0.95);
  });

  it("enriches trend points with input-side cache hit rates", () => {
    const points = enrichTrendPointsWithHitRate([
      {
        label: "2026-12-01",
        start: "2026-12-01T00:00:00.000Z",
        totalTokens: 1000,
        inputTokens: 100,
        outputTokens: 100,
        reasoningTokens: 0,
        cachedTokens: 700,
        cacheCreationTokens: 100,
        estimatedCostUsd: 1,
        totalSeconds: 60,
      },
      {
        label: "2026-12-02",
        start: "2026-12-02T00:00:00.000Z",
        totalTokens: 200,
        inputTokens: 0,
        outputTokens: 200,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        estimatedCostUsd: 0.2,
        totalSeconds: 10,
      },
    ]);

    expect(points[0]?.cacheHitRate).toBeCloseTo(700 / 900, 6);
    expect(points[1]?.cacheHitRate).toBeNull();
  });
});
