import { afterEach, describe, expect, it, vi } from "vitest";
import { assertJsonContentType, assertSameOriginRequest } from "./csrf";

describe("assertSameOriginRequest", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects cross-site Fetch Metadata requests", async () => {
    const request = new Request("https://app.example.com/api/usage/keys", {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site" },
    });

    const response = assertSameOriginRequest(request);
    expect(response?.status).toBe(403);
    await expect(response?.json()).resolves.toEqual({
      error: "FORBIDDEN_ORIGIN",
    });
  });

  it("rejects mismatched or malformed Origin headers", () => {
    vi.stubEnv("APP_ORIGIN", "https://app.example.com");

    for (const origin of [
      "https://evil.example.com",
      "https://sub.app.example.com",
      "null",
      "javascript:alert(1)",
      "not-a-url",
    ]) {
      const request = new Request("https://app.example.com/api/usage/keys", {
        method: "POST",
        headers: { origin },
      });
      expect(assertSameOriginRequest(request)?.status).toBe(403);
    }
  });

  it("allows matching Origin and Referer headers", () => {
    vi.stubEnv("APP_ORIGIN", "https://app.example.com");

    const withOrigin = new Request("https://app.example.com/api/usage/keys", {
      method: "POST",
      headers: {
        origin: "https://app.example.com",
        "sec-fetch-site": "same-origin",
      },
    });
    expect(assertSameOriginRequest(withOrigin)).toBeNull();

    const withReferer = new Request("https://app.example.com/api/usage/keys", {
      method: "POST",
      headers: {
        referer: "https://app.example.com/en/settings/cli-keys",
      },
    });
    expect(assertSameOriginRequest(withReferer)).toBeNull();
  });

  it("rejects mismatched Referer headers", () => {
    vi.stubEnv("APP_ORIGIN", "https://app.example.com");

    const request = new Request("https://app.example.com/api/usage/keys", {
      method: "POST",
      headers: { referer: "https://evil.example.com/page" },
    });
    expect(assertSameOriginRequest(request)?.status).toBe(403);
  });

  it("rejects same-site requests without Origin or Referer", () => {
    vi.stubEnv("APP_ORIGIN", "https://app.example.com");

    const request = new Request("https://app.example.com/api/usage/keys", {
      method: "POST",
      headers: { "sec-fetch-site": "same-site" },
    });
    expect(assertSameOriginRequest(request)?.status).toBe(403);
  });

  it("does not accept request.url origin in production when configured origin differs", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_ORIGIN", "https://prod.example.com");

    const request = new Request("https://internal.example.com/api/usage/keys", {
      method: "POST",
      headers: { origin: "https://internal.example.com" },
    });
    expect(assertSameOriginRequest(request)?.status).toBe(403);
  });
});

describe("assertJsonContentType", () => {
  it("allows JSON media types and missing Content-Type", () => {
    for (const contentType of [
      undefined,
      "application/json",
      "application/json; charset=utf-8",
      "application/merge-patch+json",
    ]) {
      const request = new Request("https://app.example.com/api/usage/keys", {
        method: "POST",
        headers: contentType ? { "content-type": contentType } : {},
      });
      expect(assertJsonContentType(request)).toBeNull();
    }
  });

  it("rejects non-JSON Content-Type headers with 415", async () => {
    for (const contentType of [
      "text/plain",
      "text/plain; charset=utf-8",
      "application/x-www-form-urlencoded",
      "multipart/form-data; boundary=abc",
    ]) {
      const request = new Request("https://app.example.com/api/usage/keys", {
        method: "POST",
        headers: { "content-type": contentType },
      });
      const response = assertJsonContentType(request);
      expect(response?.status).toBe(415);
      await expect(response?.json()).resolves.toEqual({
        error: "UNSUPPORTED_MEDIA_TYPE",
      });
    }
  });
});
