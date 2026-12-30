import { describe, expect, it } from "vitest";
import {
  buildAnnualComparisons,
  buildAnnualRhythm,
  computeAnnualStreaks,
  computeTopPercentile,
  resolveAnnualChronotype,
  resolveAnnualPersona,
} from "./metrics";

describe("annual metrics helpers", () => {
  describe("computeAnnualStreaks", () => {
    it("returns empty streaks when no valid active dates exist", () => {
      expect(computeAnnualStreaks([], "2026-12-30")).toEqual({
        longestStreak: 0,
        longestStreakStart: null,
        longestStreakEnd: null,
        currentStreak: 0,
        firstActiveDate: null,
        lastActiveDate: null,
      });

      expect(computeAnnualStreaks(["not-a-date"], "2026-12-30")).toEqual({
        longestStreak: 0,
        longestStreakStart: null,
        longestStreakEnd: null,
        currentStreak: 0,
        firstActiveDate: null,
        lastActiveDate: null,
      });
    });

    it("computes longest streak across leap day and deduplicates unsorted inputs", () => {
      const result = computeAnnualStreaks(
        [
          "2024-03-01",
          "2024-02-28",
          "2024-02-29",
          "2024-02-29",
          "2024-01-05",
          "2024-12-30",
          "2024-12-31",
        ],
        "2024-12-31",
      );

      expect(result).toEqual({
        longestStreak: 3,
        longestStreakStart: "2024-02-28",
        longestStreakEnd: "2024-03-01",
        currentStreak: 2,
        firstActiveDate: "2024-01-05",
        lastActiveDate: "2024-12-31",
      });
    });

    it("counts yesterday as active for currentStreak and resets when broken", () => {
      const activeYesterday = computeAnnualStreaks(
        ["2026-12-27", "2026-12-28", "2026-12-29"],
        "2026-12-30",
      );
      expect(activeYesterday.currentStreak).toBe(3);

      const broken = computeAnnualStreaks(
        ["2026-12-27", "2026-12-28"],
        "2026-12-30",
      );
      expect(broken.currentStreak).toBe(0);
      expect(broken.longestStreak).toBe(2);

      const invalidRef = computeAnnualStreaks(["2026-12-30"], "invalid");
      expect(invalidRef.currentStreak).toBe(0);
    });
  });

  describe("resolveAnnualChronotype and buildAnnualRhythm", () => {
    it("defaults to day_architect when hourly histogram is empty or zero", () => {
      expect(resolveAnnualChronotype([])).toBe("day_architect");
      expect(
        resolveAnnualChronotype([
          { hour: 2, totalTokens: 0 },
          { hour: -1, totalTokens: 500 },
          { hour: 25, totalTokens: 500 },
        ]),
      ).toBe("day_architect");
    });

    it("classifies all four 6-hour chronotype bands accurately", () => {
      expect(resolveAnnualChronotype([{ hour: 7, totalTokens: 1_000 }])).toBe(
        "early_bird",
      );
      expect(resolveAnnualChronotype([{ hour: 14, totalTokens: 1_000 }])).toBe(
        "day_architect",
      );
      expect(resolveAnnualChronotype([{ hour: 20, totalTokens: 1_000 }])).toBe(
        "evening_sprinter",
      );
      expect(
        resolveAnnualChronotype([
          { hour: 23, totalTokens: 600 },
          { hour: 1, totalTokens: 500 },
          { hour: 14, totalTokens: 800 },
        ]),
      ).toBe("night_owl");
    });

    it("normalizes SQL rows into 24 hourly buckets with peak hour and weekend share", () => {
      const rhythm = buildAnnualRhythm([
        { hour: 22, isWeekend: false, totalTokens: 300 },
        { hour: 22, isWeekend: true, totalTokens: 200 },
        { hour: 1, isWeekend: true, totalTokens: 100 },
        { hour: 99, isWeekend: true, totalTokens: 9999 },
      ]);

      expect(rhythm.hourly).toHaveLength(24);
      expect(rhythm.hourly[22].totalTokens).toBe(500);
      expect(rhythm.hourly[1].totalTokens).toBe(100);
      expect(rhythm.hourly[0].totalTokens).toBe(0);
      expect(rhythm.peakHour).toBe(22);
      expect(rhythm.chronotype).toBe("evening_sprinter");
      expect(rhythm.weekendShare).toBeCloseTo(300 / 600, 6);
    });

    it("returns null peakHour and 0 weekendShare for empty rows", () => {
      const rhythm = buildAnnualRhythm([]);
      expect(rhythm.hourly).toHaveLength(24);
      expect(rhythm.peakHour).toBeNull();
      expect(rhythm.chronotype).toBe("day_architect");
      expect(rhythm.weekendShare).toBe(0);
    });
  });

  describe("resolveAnnualPersona", () => {
    const baseInput = {
      totalTokens: 10_000_000,
      reasoningShare: 0.05,
      cacheHitRate: 0.4,
      chronotype: "day_architect" as const,
      hourly: [{ hour: 14, totalTokens: 10_000_000 }],
      distinctModelCount: 2,
      distinctToolCount: 1,
      activeDays: 40,
      longestStreak: 7,
    };

    it("returns token_pioneer when there are no tokens or no specialized trait dominates", () => {
      expect(
        resolveAnnualPersona({
          ...baseInput,
          totalTokens: 0,
          reasoningShare: 0.5,
        }),
      ).toBe("token_pioneer");
      expect(resolveAnnualPersona(baseInput)).toBe("token_pioneer");
    });

    it("classifies deep_thinker, night_voyager, marathon_builder, polyglot_conductor, and cache_alchemist", () => {
      expect(resolveAnnualPersona({ ...baseInput, reasoningShare: 0.2 })).toBe(
        "deep_thinker",
      );

      expect(
        resolveAnnualPersona({
          ...baseInput,
          chronotype: "night_owl",
          hourly: [
            { hour: 1, totalTokens: 4_000_000 },
            { hour: 14, totalTokens: 6_000_000 },
          ],
        }),
      ).toBe("night_voyager");

      // night_owl with <30% night share should not force night_voyager
      expect(
        resolveAnnualPersona({
          ...baseInput,
          chronotype: "night_owl",
          hourly: [
            { hour: 1, totalTokens: 2_000_000 },
            { hour: 14, totalTokens: 8_000_000 },
          ],
        }),
      ).toBe("token_pioneer");

      expect(resolveAnnualPersona({ ...baseInput, longestStreak: 21 })).toBe(
        "marathon_builder",
      );

      expect(resolveAnnualPersona({ ...baseInput, activeDays: 150 })).toBe(
        "marathon_builder",
      );

      expect(
        resolveAnnualPersona({
          ...baseInput,
          distinctModelCount: 4,
          distinctToolCount: 2,
        }),
      ).toBe("polyglot_conductor");

      expect(
        resolveAnnualPersona({
          ...baseInput,
          distinctModelCount: 6,
          distinctToolCount: 1,
        }),
      ).toBe("polyglot_conductor");

      expect(resolveAnnualPersona({ ...baseInput, cacheHitRate: 0.72 })).toBe(
        "cache_alchemist",
      );
    });
  });

  describe("buildAnnualComparisons", () => {
    it("computes novel equivalents, code lines, and cache saved tokens", () => {
      expect(
        buildAnnualComparisons({
          totalTokens: 1_260_000,
          outputTokens: 120_000,
          cachedTokens: 850_000,
        }),
      ).toEqual({
        novelEquivalents: 10.5,
        codeLinesEstimated: 10_000,
        cacheSavedTokens: 850_000,
      });

      expect(
        buildAnnualComparisons({
          totalTokens: -10,
          outputTokens: 0,
          cachedTokens: -5,
        }),
      ).toEqual({
        novelEquivalents: 0,
        codeLinesEstimated: 0,
        cacheSavedTokens: 0,
      });
    });
  });

  describe("computeTopPercentile", () => {
    it("returns null for invalid or unranked inputs", () => {
      expect(computeTopPercentile(null, 100)).toBeNull();
      expect(computeTopPercentile(0, 100)).toBeNull();
      expect(computeTopPercentile(1, 0)).toBeNull();
      expect(computeTopPercentile(101, 100)).toBeNull();
      expect(computeTopPercentile(Number.NaN, 100)).toBeNull();
    });

    it("formats top percentiles accurately across sub-1%, single-digit, and double-digit scales", () => {
      expect(computeTopPercentile(1, 100_000)).toBe(0.1);
      expect(computeTopPercentile(1, 1_000)).toBe(0.1);
      expect(computeTopPercentile(5, 1_000)).toBe(0.5);
      expect(computeTopPercentile(1, 100)).toBe(1);
      expect(computeTopPercentile(25, 1_000)).toBe(2.5);
      expect(computeTopPercentile(15, 100)).toBe(15);
      expect(computeTopPercentile(100, 100)).toBe(100);
    });
  });
});
