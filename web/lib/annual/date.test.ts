import { describe, expect, it } from "vitest";
import {
  ANNUAL_SUMMARY_MIN_YEAR,
  getAnnualReferenceEndDateKey,
  getCurrentShanghaiYear,
  getDefaultAnnualSummaryYear,
  getTotalDaysInYear,
  isLeapYear,
  parseAnnualCardTheme,
  parseAnnualSummaryYear,
  resolveAnnualSummaryWindow,
} from "./date";
import {
  ANNUAL_CARD_TEMPLATES,
  ANNUAL_CARD_THEMES,
  ANNUAL_CHRONOTYPES,
  ANNUAL_PERSONAS,
} from "./types";

describe("annual date helpers", () => {
  it("re-exports domain constant tuples from the client-safe barrel", () => {
    expect(ANNUAL_CARD_THEMES).toHaveLength(5);
    expect(ANNUAL_CARD_TEMPLATES).toHaveLength(4);
    expect(ANNUAL_PERSONAS).toHaveLength(6);
    expect(ANNUAL_CHRONOTYPES).toHaveLength(4);
  });

  describe("getCurrentShanghaiYear", () => {
    it("switches year at Shanghai midnight (UTC+8)", () => {
      // 2026-12-31 23:59:59 Asia/Shanghai
      expect(getCurrentShanghaiYear(new Date("2026-12-31T15:59:59.000Z"))).toBe(
        2026,
      );
      // 2027-01-01 00:00:00 Asia/Shanghai
      expect(getCurrentShanghaiYear(new Date("2026-12-31T16:00:00.000Z"))).toBe(
        2027,
      );
    });
  });

  describe("getDefaultAnnualSummaryYear", () => {
    it("returns current Shanghai year from February through December", () => {
      expect(
        getDefaultAnnualSummaryYear(new Date("2026-12-30T12:00:00.000Z")),
      ).toBe(2026);
      // 2027-02-01 00:00:00 Asia/Shanghai
      expect(
        getDefaultAnnualSummaryYear(new Date("2027-01-31T16:00:00.000Z")),
      ).toBe(2027);
    });

    it("returns previous year throughout January in Shanghai time", () => {
      // 2027-01-01 00:00:00 Asia/Shanghai
      expect(
        getDefaultAnnualSummaryYear(new Date("2026-12-31T16:00:00.000Z")),
      ).toBe(2026);
      expect(
        getDefaultAnnualSummaryYear(new Date("2027-01-15T08:00:00.000Z")),
      ).toBe(2026);
      // 2027-01-31 23:59:59 Asia/Shanghai
      expect(
        getDefaultAnnualSummaryYear(new Date("2027-01-31T15:59:59.000Z")),
      ).toBe(2026);
    });

    it("never drops below ANNUAL_SUMMARY_MIN_YEAR", () => {
      expect(
        getDefaultAnnualSummaryYear(new Date("2024-01-10T00:00:00.000Z")),
      ).toBe(ANNUAL_SUMMARY_MIN_YEAR);
    });
  });

  describe("parseAnnualSummaryYear", () => {
    const now = new Date("2026-12-30T12:00:00.000Z");

    it("accepts valid 4-digit strings and integers within range", () => {
      expect(parseAnnualSummaryYear("2024", now)).toBe(2024);
      expect(parseAnnualSummaryYear(" 2026 ", now)).toBe(2026);
      expect(parseAnnualSummaryYear(2025, now)).toBe(2025);
      expect(parseAnnualSummaryYear(2026, now)).toBe(2026);
    });

    it("rejects out-of-range, non-integer, or malformed values", () => {
      expect(parseAnnualSummaryYear(null, now)).toBeNull();
      expect(parseAnnualSummaryYear(undefined, now)).toBeNull();
      expect(parseAnnualSummaryYear("", now)).toBeNull();
      expect(parseAnnualSummaryYear("2023", now)).toBeNull();
      expect(parseAnnualSummaryYear("2027", now)).toBeNull();
      expect(parseAnnualSummaryYear("2026.0", now)).toBeNull();
      expect(parseAnnualSummaryYear("2026abc", now)).toBeNull();
      expect(parseAnnualSummaryYear("26", now)).toBeNull();
      expect(parseAnnualSummaryYear(2026.5, now)).toBeNull();
      expect(parseAnnualSummaryYear(Number.NaN, now)).toBeNull();
      expect(parseAnnualSummaryYear(Number.POSITIVE_INFINITY, now)).toBeNull();
    });
  });

  describe("parseAnnualCardTheme", () => {
    it("accepts all supported themes case-insensitively", () => {
      expect(parseAnnualCardTheme("newyear")).toBe("newyear");
      expect(parseAnnualCardTheme("OBSIDIAN")).toBe("obsidian");
      expect(parseAnnualCardTheme(" aurora ")).toBe("aurora");
      expect(parseAnnualCardTheme("indigo")).toBe("indigo");
      expect(parseAnnualCardTheme("paper")).toBe("paper");
    });

    it("defaults to newyear for missing or unknown themes", () => {
      expect(parseAnnualCardTheme(null)).toBe("newyear");
      expect(parseAnnualCardTheme(undefined)).toBe("newyear");
      expect(parseAnnualCardTheme("")).toBe("newyear");
      expect(parseAnnualCardTheme("neon")).toBe("newyear");
    });
  });

  describe("leap year helpers", () => {
    it("handles standard and century leap year rules", () => {
      expect(isLeapYear(2024)).toBe(true);
      expect(isLeapYear(2026)).toBe(false);
      expect(isLeapYear(2000)).toBe(true);
      expect(isLeapYear(1900)).toBe(false);
      expect(getTotalDaysInYear(2024)).toBe(366);
      expect(getTotalDaysInYear(2026)).toBe(365);
    });
  });

  describe("resolveAnnualSummaryWindow", () => {
    it("computes Shanghai UTC boundaries and elapsed days for an in-progress year", () => {
      // 2026-12-30 12:00:00 Asia/Shanghai
      const now = new Date("2026-12-30T04:00:00.000Z");
      const window = resolveAnnualSummaryWindow(2026, now);

      expect(window.year).toBe(2026);
      expect(window.startUtc.toISOString()).toBe("2025-12-31T16:00:00.000Z");
      expect(window.endUtcExclusive.toISOString()).toBe(
        "2026-12-31T16:00:00.000Z",
      );
      expect(window.startDateKey).toBe("2026-01-01");
      expect(window.endDateKey).toBe("2026-12-31");
      expect(window.isYearInProgress).toBe(true);
      expect(window.totalDaysInYear).toBe(365);
      expect(window.elapsedDays).toBe(364);
    });

    it("returns elapsedDays = 1 on Jan 1 of an in-progress year", () => {
      const now = new Date("2025-12-31T16:05:00.000Z");
      const window = resolveAnnualSummaryWindow(2026, now);
      expect(window.isYearInProgress).toBe(true);
      expect(window.elapsedDays).toBe(1);
    });

    it("marks completed past leap years as complete with 366 elapsed days", () => {
      const now = new Date("2026-12-30T04:00:00.000Z");
      const window = resolveAnnualSummaryWindow(2024, now);

      expect(window.startUtc.toISOString()).toBe("2023-12-31T16:00:00.000Z");
      expect(window.endUtcExclusive.toISOString()).toBe(
        "2024-12-31T16:00:00.000Z",
      );
      expect(window.isYearInProgress).toBe(false);
      expect(window.totalDaysInYear).toBe(366);
      expect(window.elapsedDays).toBe(366);
    });

    it("returns 0 elapsed days if queried for a future year", () => {
      const now = new Date("2026-12-30T04:00:00.000Z");
      const window = resolveAnnualSummaryWindow(2027, now);

      expect(window.isYearInProgress).toBe(false);
      expect(window.elapsedDays).toBe(0);
    });
  });

  describe("getAnnualReferenceEndDateKey", () => {
    it("returns today in Shanghai for an in-progress year and Dec 31 for past years", () => {
      const now = new Date("2026-12-30T04:00:00.000Z");
      const inProgress = resolveAnnualSummaryWindow(2026, now);
      const completed = resolveAnnualSummaryWindow(2025, now);

      expect(getAnnualReferenceEndDateKey(inProgress, now)).toBe("2026-12-30");
      expect(getAnnualReferenceEndDateKey(completed, now)).toBe("2025-12-31");
    });

    it("clamps an out-of-window now date when window is marked in progress", () => {
      const window = resolveAnnualSummaryWindow(
        2026,
        new Date("2026-06-01T00:00:00.000Z"),
      );
      expect(
        getAnnualReferenceEndDateKey(
          window,
          new Date("2025-05-01T00:00:00.000Z"),
        ),
      ).toBe("2026-01-01");
      expect(
        getAnnualReferenceEndDateKey(
          window,
          new Date("2027-05-01T00:00:00.000Z"),
        ),
      ).toBe("2026-12-31");
    });
  });
});
