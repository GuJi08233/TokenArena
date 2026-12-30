import { getShanghaiDateKey } from "@/lib/leaderboard/date";
import {
  ANNUAL_CARD_THEMES,
  type AnnualCardTheme,
  type AnnualSummaryWindow,
} from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const FOUR_DIGIT_YEAR_PATTERN = /^\d{4}$/;
const ANNUAL_CARD_THEME_SET = new Set<string>(ANNUAL_CARD_THEMES);

export const ANNUAL_SUMMARY_MIN_YEAR = 2024;

interface ShanghaiCalendarDate {
  year: number;
  month: number;
  day: number;
}

function getShanghaiCalendarDate(now: Date): ShanghaiCalendarDate {
  const shifted = new Date(now.getTime() + SHANGHAI_OFFSET_MS);

  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

export function getCurrentShanghaiYear(now = new Date()): number {
  return getShanghaiCalendarDate(now).year;
}

/**
 * Default target year for the New Year Annual Summary in `Asia/Shanghai`:
 * during January (month === 1) people are still reviewing the year that just
 * closed, so default to `shanghaiYear - 1`; from February onward default to
 * `shanghaiYear`.
 */
export function getDefaultAnnualSummaryYear(now = new Date()): number {
  const { year, month } = getShanghaiCalendarDate(now);

  if (month === 1) {
    return Math.max(ANNUAL_SUMMARY_MIN_YEAR, year - 1);
  }

  return Math.max(ANNUAL_SUMMARY_MIN_YEAR, year);
}

/**
 * Parse and validate an annual summary year within
 * `[ANNUAL_SUMMARY_MIN_YEAR, currentShanghaiYear]`.
 */
export function parseAnnualSummaryYear(
  raw: string | number | null | undefined,
  now = new Date(),
): number | null {
  if (raw === null || raw === undefined) {
    return null;
  }

  let parsed: number;

  if (typeof raw === "number") {
    if (!Number.isInteger(raw)) {
      return null;
    }
    parsed = raw;
  } else {
    const trimmed = raw.trim();
    if (!FOUR_DIGIT_YEAR_PATTERN.test(trimmed)) {
      return null;
    }
    parsed = Number(trimmed);
  }

  const maxYear = getCurrentShanghaiYear(now);

  if (parsed < ANNUAL_SUMMARY_MIN_YEAR || parsed > maxYear) {
    return null;
  }

  return parsed;
}

export function parseAnnualCardTheme(
  raw: string | null | undefined,
): AnnualCardTheme {
  if (!raw) {
    return "newyear";
  }

  const normalized = raw.trim().toLowerCase();

  return ANNUAL_CARD_THEME_SET.has(normalized)
    ? (normalized as AnnualCardTheme)
    : "newyear";
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function getTotalDaysInYear(year: number): number {
  return isLeapYear(year) ? 366 : 365;
}

/**
 * Resolve exact UTC boundaries and calendar metadata for a full `Asia/Shanghai`
 * calendar year (`YYYY-01-01 00:00:00+08:00` inclusive to
 * `(YYYY+1)-01-01 00:00:00+08:00` exclusive).
 */
export function resolveAnnualSummaryWindow(
  year: number,
  now = new Date(),
): AnnualSummaryWindow {
  const startUtc = new Date(Date.UTC(year, 0, 1) - SHANGHAI_OFFSET_MS);
  const endUtcExclusive = new Date(
    Date.UTC(year + 1, 0, 1) - SHANGHAI_OFFSET_MS,
  );
  const totalDaysInYear = getTotalDaysInYear(year);
  const shanghaiNow = getShanghaiCalendarDate(now);
  const isYearInProgress = year === shanghaiNow.year;

  let elapsedDays: number;

  if (year < shanghaiNow.year) {
    elapsedDays = totalDaysInYear;
  } else if (year > shanghaiNow.year) {
    elapsedDays = 0;
  } else {
    const startOfYearCalendarUtc = Date.UTC(year, 0, 1);
    const todayCalendarUtc = Date.UTC(
      shanghaiNow.year,
      shanghaiNow.month - 1,
      shanghaiNow.day,
    );
    const rawElapsed =
      Math.floor((todayCalendarUtc - startOfYearCalendarUtc) / DAY_MS) + 1;
    elapsedDays = Math.min(totalDaysInYear, Math.max(1, rawElapsed));
  }

  return {
    year,
    startUtc,
    endUtcExclusive,
    startDateKey: `${year}-01-01`,
    endDateKey: `${year}-12-31`,
    isYearInProgress,
    totalDaysInYear,
    elapsedDays,
  };
}

/**
 * Reference end date (`YYYY-MM-DD` in `Asia/Shanghai`) used when computing
 * `currentStreak` for an annual summary window.
 */
export function getAnnualReferenceEndDateKey(
  window: AnnualSummaryWindow,
  now = new Date(),
): string {
  if (!window.isYearInProgress) {
    return window.endDateKey;
  }

  const todayKey = getShanghaiDateKey(now);

  if (todayKey < window.startDateKey) {
    return window.startDateKey;
  }

  if (todayKey > window.endDateKey) {
    return window.endDateKey;
  }

  return todayKey;
}
