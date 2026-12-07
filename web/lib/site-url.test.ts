import { afterEach, describe, expect, it, vi } from "vitest";
import { parseRequestOrigin } from "./request-origin";
import { buildAbsoluteUrl, getAppOrigin, resolveAppLocale } from "./site-url";

describe("resolveAppLocale", () => {
  it("returns the locale when it is supported", () => {
    expect(resolveAppLocale("zh")).toBe("zh");
  });

  it("returns defaultLocale when the locale is not supported", () => {
    expect(resolveAppLocale("xx")).toBe("en");
  });

  it("returns defaultLocale when value is null", () => {
    expect(resolveAppLocale(null)).toBe("en");
  });

  it("returns defaultLocale when value is undefined", () => {
    expect(resolveAppLocale(undefined)).toBe("en");
  });
});

describe("getAppOrigin", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("prefers server-only APP_ORIGIN when set", () => {
    vi.stubEnv("APP_ORIGIN", "https://server.example.com/path");
    vi.stubEnv("NEXT_PUBLIC_APP_ORIGIN", "https://public.example.com");
    expect(getAppOrigin()).toBe("https://server.example.com");
  });

  it("returns NEXT_PUBLIC_APP_ORIGIN when set", () => {
    vi.stubEnv("APP_ORIGIN", "");
    vi.stubEnv("NEXT_PUBLIC_APP_ORIGIN", "https://example.com");
    expect(getAppOrigin()).toBe("https://example.com");
  });

  it("falls back to BETTER_AUTH_URL when APP_ORIGIN and NEXT_PUBLIC_APP_ORIGIN are not set", () => {
    vi.stubEnv("APP_ORIGIN", "");
    vi.stubEnv("NEXT_PUBLIC_APP_ORIGIN", "");
    vi.stubEnv("BETTER_AUTH_URL", "https://auth.example.com");
    expect(getAppOrigin()).toBe("https://auth.example.com");
  });

  it("rejects non-http(s) origins and returns null when none are valid", () => {
    vi.stubEnv("APP_ORIGIN", "javascript:alert(1)");
    vi.stubEnv("NEXT_PUBLIC_APP_ORIGIN", "ftp://example.com");
    vi.stubEnv("BETTER_AUTH_URL", "");
    expect(getAppOrigin()).toBeNull();
  });
});

describe("parseRequestOrigin", () => {
  it("takes the first comma-separated x-forwarded-proto and returns normalized origin", () => {
    expect(parseRequestOrigin("arena.example.com", "https, http")).toBe(
      "https://arena.example.com",
    );
    expect(parseRequestOrigin("localhost:3000", "http")).toBe(
      "http://localhost:3000",
    );
    expect(parseRequestOrigin("arena.example.com", null)).toBe(
      "https://arena.example.com",
    );
  });

  it("rejects non-http(s) protocols and smuggled or malformed hosts", () => {
    expect(parseRequestOrigin(null, "https")).toBeUndefined();
    expect(
      parseRequestOrigin("arena.example.com", "javascript"),
    ).toBeUndefined();
    expect(
      parseRequestOrigin("arena.example.com", "ftp, https"),
    ).toBeUndefined();
    expect(parseRequestOrigin("evil.com/path", "https")).toBeUndefined();
    expect(parseRequestOrigin("user@evil.com", "https")).toBeUndefined();
    expect(parseRequestOrigin("evil.com?x=1", "https")).toBeUndefined();
    expect(parseRequestOrigin("evil.com#frag", "https")).toBeUndefined();
  });
});

describe("buildAbsoluteUrl", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns a full URL when origin is available", () => {
    vi.stubEnv("APP_ORIGIN", "");
    vi.stubEnv("NEXT_PUBLIC_APP_ORIGIN", "https://example.com");
    expect(buildAbsoluteUrl("/path")).toBe("https://example.com/path");
  });

  it("returns null when no origin is available", () => {
    vi.stubEnv("APP_ORIGIN", "");
    vi.stubEnv("NEXT_PUBLIC_APP_ORIGIN", "");
    vi.stubEnv("BETTER_AUTH_URL", "");
    expect(buildAbsoluteUrl("/path")).toBeNull();
  });
});
