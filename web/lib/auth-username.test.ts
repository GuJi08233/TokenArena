import { describe, expect, it } from "vitest";
import {
  isReservedUsername,
  isValidUsername,
  normalizeUsername,
  RESERVED_USERNAMES,
} from "./auth-username";

describe("normalizeUsername", () => {
  it("trims and lowercases the username", () => {
    expect(normalizeUsername("  Hello  ")).toBe("hello");
  });
});

describe("isValidUsername", () => {
  it("returns true for valid usernames including single interior dots", () => {
    expect(isValidUsername("valid_name123")).toBe(true);
    expect(isValidUsername("foo.bar")).toBe(true);
    expect(isValidUsername("alice.a1b2c3")).toBe(true);
    expect(isValidUsername("abc")).toBe(true);
    expect(isValidUsername("a".repeat(30))).toBe(true);
  });

  it("returns false for spaces and special characters", () => {
    expect(isValidUsername("invalid name!")).toBe(false);
  });

  it("enforces length bounds 3..30", () => {
    expect(isValidUsername("ab")).toBe(false);
    expect(isValidUsername("a".repeat(31))).toBe(false);
  });

  it("disallows dot-only, leading, trailing, and consecutive dots", () => {
    for (const invalid of ["...", ".env", "alice.", "a..b", "..foo"]) {
      expect(isValidUsername(invalid)).toBe(false);
    }
  });

  it("rejects reserved usernames case-insensitively", () => {
    for (const reserved of RESERVED_USERNAMES) {
      expect(isReservedUsername(reserved)).toBe(true);
      expect(isValidUsername(reserved)).toBe(false);
      expect(isValidUsername(reserved.toUpperCase())).toBe(false);
    }
  });
});
