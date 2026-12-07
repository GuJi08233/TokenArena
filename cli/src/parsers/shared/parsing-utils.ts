import { trimTrailingSeparators } from "../../infrastructure/fs/utils.js";

export const MIN_VALID_TIMESTAMP_MS = Date.UTC(2020, 0, 1);
export const MAX_VALID_TIMESTAMP_MS = Date.UTC(2080, 0, 1);
const MAX_JS_DATE_MS = 8.64e15;

/**
 * Parse an untrusted token counter into a safe non-negative integer, or `null`
 * when the value is absent, boolean, blank, negative, fractional, or unsafe.
 */
export function parseOptionalTokenCount(value: unknown): number | null {
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    typeof value === "symbol"
  ) {
    return null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return null;
    }
    return parsed;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      return null;
    }
    return value;
  }
  return null;
}

/**
 * Parse an untrusted token counter into a safe non-negative integer, falling
 * back to `0` when absent or invalid.
 */
export function safeTokenCount(value: unknown): number {
  return parseOptionalTokenCount(value) ?? 0;
}

export interface SafeTimestampOptions {
  /** Minimum accepted timestamp in Unix ms (defaults to 2020-01-01T00:00:00Z). */
  minMs?: number;
  /** Maximum accepted timestamp in Unix ms (defaults to 2080-01-01T00:00:00Z). */
  maxMs?: number;
}

/**
 * Parse an untrusted timestamp (Unix seconds, Unix ms, numeric epoch string,
 * ISO string, or Date) into a valid bounded `Date`, rejecting `null`, `""`,
 * booleans, epoch `<= 0`, out-of-range dates, and `Invalid Date`.
 */
export function safeTimestamp(
  value: unknown,
  options?: SafeTimestampOptions,
): Date | null {
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    typeof value === "symbol"
  ) {
    return null;
  }

  const minMs = options?.minMs ?? MIN_VALID_TIMESTAMP_MS;
  const maxMs = options?.maxMs ?? MAX_VALID_TIMESTAMP_MS;

  let ms: number;
  if (value instanceof Date) {
    ms = value.getTime();
  } else if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) {
      return null;
    }
    ms = normalizeEpochNumberToMs(value);
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric) || numeric <= 0) {
        return null;
      }
      ms = normalizeEpochNumberToMs(numeric);
    } else {
      ms = Date.parse(trimmed);
    }
  } else {
    return null;
  }

  if (
    !Number.isFinite(ms) ||
    Math.abs(ms) > MAX_JS_DATE_MS ||
    ms < minMs ||
    ms >= maxMs
  ) {
    return null;
  }

  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date;
}

function normalizeEpochNumberToMs(value: number): number {
  // Seconds (10 digits, ~2001-2286): < 1e11; ms (13 digits): 1e11..1e14;
  // microseconds (16 digits): 1e14..1e17; nanoseconds (19 digits): >= 1e17.
  if (value < 1e11) {
    return value * 1000;
  }
  if (value >= 1e17) {
    return value / 1_000_000;
  }
  if (value >= 1e14) {
    return value / 1000;
  }
  return value;
}

/**
 * Extract the leaf directory/project name from either POSIX or Windows paths
 * safely across all operating systems without quadratic regex backtracking.
 */
export function extractProjectLeaf(
  rawPath: string | null | undefined,
  fallback = "unknown",
): string {
  if (typeof rawPath !== "string") {
    return fallback;
  }
  const trimmed = trimTrailingSeparators(rawPath.trim(), "/\\");
  if (!trimmed) {
    return fallback;
  }
  // Reject bare Windows drive prefixes like "C:"
  if (/^[a-zA-Z]:$/.test(trimmed)) {
    return fallback;
  }
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  const leaf = parts[parts.length - 1];
  if (!leaf || /^[a-zA-Z]:$/.test(leaf)) {
    return fallback;
  }
  return leaf;
}

/** Strip a leading UTF-8 BOM (`\uFEFF`) if present. */
export function stripUtf8Bom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}
