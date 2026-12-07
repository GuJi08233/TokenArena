import { describe, expect, it } from "vitest";
import {
  extractProjectLeaf,
  MAX_VALID_TIMESTAMP_MS,
  MIN_VALID_TIMESTAMP_MS,
  parseOptionalTokenCount,
  safeTimestamp,
  safeTokenCount,
  stripUtf8Bom,
} from "./parsing-utils";

describe("parseOptionalTokenCount", () => {
  it("parses valid non-negative safe integers from numbers and numeric strings", () => {
    expect(parseOptionalTokenCount(0)).toBe(0);
    expect(parseOptionalTokenCount(42)).toBe(42);
    expect(parseOptionalTokenCount(Number.MAX_SAFE_INTEGER)).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(parseOptionalTokenCount("0")).toBe(0);
    expect(parseOptionalTokenCount(" 12345 ")).toBe(12345);
  });

  it("returns null for absent, boolean, negative, fractional, unsafe, or non-numeric values", () => {
    expect(parseOptionalTokenCount(null)).toBeNull();
    expect(parseOptionalTokenCount(undefined)).toBeNull();
    expect(parseOptionalTokenCount(true)).toBeNull();
    expect(parseOptionalTokenCount(false)).toBeNull();
    expect(parseOptionalTokenCount(Symbol("tokens"))).toBeNull();
    expect(parseOptionalTokenCount("")).toBeNull();
    expect(parseOptionalTokenCount("   ")).toBeNull();
    expect(parseOptionalTokenCount(-1)).toBeNull();
    expect(parseOptionalTokenCount("-10")).toBeNull();
    expect(parseOptionalTokenCount(1.5)).toBeNull();
    expect(parseOptionalTokenCount("3.14")).toBeNull();
    expect(parseOptionalTokenCount(Number.NaN)).toBeNull();
    expect(parseOptionalTokenCount(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseOptionalTokenCount(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(parseOptionalTokenCount(Number.MAX_SAFE_INTEGER + 1)).toBeNull();
    expect(parseOptionalTokenCount({})).toBeNull();
    expect(parseOptionalTokenCount([])).toBeNull();
    expect(parseOptionalTokenCount("abc")).toBeNull();
  });
});

describe("safeTokenCount", () => {
  it("returns parsed integer counts and falls back to 0 for invalid values", () => {
    expect(safeTokenCount(100)).toBe(100);
    expect(safeTokenCount(" 250 ")).toBe(250);
    expect(safeTokenCount(null)).toBe(0);
    expect(safeTokenCount(undefined)).toBe(0);
    expect(safeTokenCount(true)).toBe(0);
    expect(safeTokenCount(-5)).toBe(0);
    expect(safeTokenCount(2.5)).toBe(0);
    expect(safeTokenCount("")).toBe(0);
    expect(safeTokenCount("not-a-number")).toBe(0);
  });
});

describe("safeTimestamp", () => {
  it("normalizes Unix seconds, ms, microseconds, nanoseconds, ISO strings, and Date objects", () => {
    const expectedMs = Date.UTC(2026, 9, 1, 10, 0, 0);
    const seconds = expectedMs / 1000;
    const micros = expectedMs * 1000;
    const nanos = expectedMs * 1_000_000;

    expect(safeTimestamp(new Date(expectedMs))?.getTime()).toBe(expectedMs);
    expect(safeTimestamp(seconds)?.getTime()).toBe(expectedMs);
    expect(safeTimestamp(String(seconds))?.getTime()).toBe(expectedMs);
    expect(safeTimestamp(expectedMs)?.getTime()).toBe(expectedMs);
    expect(safeTimestamp(String(expectedMs))?.getTime()).toBe(expectedMs);
    expect(safeTimestamp(micros)?.getTime()).toBe(expectedMs);
    expect(safeTimestamp(nanos)?.getTime()).toBe(expectedMs);
    expect(safeTimestamp("  2026-10-01T10:00:00.000Z  ")?.getTime()).toBe(
      expectedMs,
    );
    expect(safeTimestamp("2026-10-01")?.toISOString()).toBe(
      "2026-10-01T00:00:00.000Z",
    );
  });

  it("enforces default [2020-01-01, 2080-01-01) bounds and supports custom bounds", () => {
    expect(safeTimestamp(MIN_VALID_TIMESTAMP_MS)?.toISOString()).toBe(
      "2020-01-01T00:00:00.000Z",
    );
    expect(safeTimestamp(MIN_VALID_TIMESTAMP_MS - 1)).toBeNull();
    expect(safeTimestamp(MAX_VALID_TIMESTAMP_MS - 1)?.toISOString()).toBe(
      "2079-12-31T23:59:59.999Z",
    );
    expect(safeTimestamp(MAX_VALID_TIMESTAMP_MS)).toBeNull();

    const customMin = Date.UTC(2025, 0, 1);
    const customMax = Date.UTC(2027, 0, 1);
    expect(
      safeTimestamp("2024-12-31T23:59:59Z", {
        minMs: customMin,
        maxMs: customMax,
      }),
    ).toBeNull();
    expect(
      safeTimestamp("2026-06-01T00:00:00Z", {
        minMs: customMin,
        maxMs: customMax,
      })?.toISOString(),
    ).toBe("2026-06-01T00:00:00.000Z");
    expect(
      safeTimestamp("2027-01-01T00:00:00Z", {
        minMs: customMin,
        maxMs: customMax,
      }),
    ).toBeNull();
  });

  it("rejects null, booleans, blank strings, epoch <= 0, invalid dates, and objects", () => {
    expect(safeTimestamp(null)).toBeNull();
    expect(safeTimestamp(undefined)).toBeNull();
    expect(safeTimestamp(true)).toBeNull();
    expect(safeTimestamp(false)).toBeNull();
    expect(safeTimestamp(Symbol("ts"))).toBeNull();
    expect(safeTimestamp(0)).toBeNull();
    expect(safeTimestamp(-1)).toBeNull();
    expect(safeTimestamp("0")).toBeNull();
    expect(safeTimestamp("-100")).toBeNull();
    expect(safeTimestamp("")).toBeNull();
    expect(safeTimestamp("   ")).toBeNull();
    expect(safeTimestamp("not-a-date")).toBeNull();
    expect(safeTimestamp(new Date("invalid"))).toBeNull();
    expect(safeTimestamp(Number.NaN)).toBeNull();
    expect(safeTimestamp(Number.POSITIVE_INFINITY)).toBeNull();
    expect(safeTimestamp({})).toBeNull();
    expect(safeTimestamp([])).toBeNull();
  });
});

describe("extractProjectLeaf", () => {
  it("extracts leaf directory names across POSIX, Windows, UNC, and mixed paths", () => {
    expect(extractProjectLeaf("/Users/dev/tokenarena")).toBe("tokenarena");
    expect(extractProjectLeaf("/Users/dev/tokenarena///")).toBe("tokenarena");
    expect(extractProjectLeaf("C:\\Users\\dev\\MyApp")).toBe("MyApp");
    expect(extractProjectLeaf("C:\\Users\\dev\\MyApp\\\\")).toBe("MyApp");
    expect(extractProjectLeaf("C:\\work/sub/mixed-proj/")).toBe("mixed-proj");
    expect(extractProjectLeaf("\\\\server\\share\\repo")).toBe("repo");
    expect(extractProjectLeaf("  /tmp/trimmed  ")).toBe("trimmed");
  });

  it("returns fallback for empty, root-only, bare drive, or non-string inputs", () => {
    expect(extractProjectLeaf(null)).toBe("unknown");
    expect(extractProjectLeaf(undefined)).toBe("unknown");
    expect(extractProjectLeaf("")).toBe("unknown");
    expect(extractProjectLeaf("   ")).toBe("unknown");
    expect(extractProjectLeaf("/")).toBe("unknown");
    expect(extractProjectLeaf("///")).toBe("unknown");
    expect(extractProjectLeaf("C:")).toBe("unknown");
    expect(extractProjectLeaf("c:\\")).toBe("unknown");
    expect(extractProjectLeaf("D:\\\\\\")).toBe("unknown");
    expect(extractProjectLeaf(undefined, "custom-fallback")).toBe(
      "custom-fallback",
    );
  });
});

describe("stripUtf8Bom", () => {
  it("strips only a single leading UTF-8 BOM", () => {
    expect(stripUtf8Bom('\uFEFF{"ok":true}')).toBe('{"ok":true}');
    expect(stripUtf8Bom('{"ok":true}')).toBe('{"ok":true}');
    expect(stripUtf8Bom("a\uFEFFb")).toBe("a\uFEFFb");
    expect(stripUtf8Bom("\uFEFF")).toBe("");
    expect(stripUtf8Bom("")).toBe("");
  });
});
