import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getOptionalSession: vi.fn(),
  getUsagePreference: vi.fn(),
  updateUsagePreference: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  getOptionalSession: mocks.getOptionalSession,
}));
vi.mock("@/lib/usage/preferences", () => ({
  getUsagePreference: mocks.getUsagePreference,
  updateUsagePreference: mocks.updateUsagePreference,
}));

import {
  resetRateLimiters,
  USAGE_PREFERENCES_PATCH_RATE_LIMIT,
} from "@/lib/rate-limit";
import { GET, PATCH } from "./route";

function patch(body: string, headers: Record<string, string> = {}) {
  return PATCH(
    new Request("https://example.com/api/usage/preferences", {
      method: "PATCH",
      headers: { "content-type": "application/json", ...headers },
      body,
    }),
  );
}

describe("usage preferences route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimiters();
    mocks.getOptionalSession.mockResolvedValue({ user: { id: "user-1" } });
  });

  it("sets Cache-Control: no-store on GET", async () => {
    mocks.getUsagePreference.mockResolvedValue({
      locale: "en",
      theme: "dark",
      timezone: "UTC",
      projectMode: "hashed",
      publicProfileEnabled: true,
      bio: null,
    });

    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects cross-site CSRF requests with 403", async () => {
    const response = await patch(JSON.stringify({ theme: "dark" }), {
      "sec-fetch-site": "cross-site",
      origin: "https://evil.example",
    });

    expect(response.status).toBe(403);
    expect(mocks.updateUsagePreference).not.toHaveBeenCalled();
  });

  it("rejects non-JSON Content-Type with 415", async () => {
    const response = await PATCH(
      new Request("https://example.com/api/usage/preferences", {
        method: "PATCH",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ theme: "dark" }),
      }),
    );

    expect(response.status).toBe(415);
    expect(mocks.updateUsagePreference).not.toHaveBeenCalled();
  });

  it("answers 400 for an invalid time zone instead of throwing", async () => {
    const response = await patch(JSON.stringify({ timezone: "Mars/Base" }));

    expect(response.status).toBe(400);
    expect(mocks.updateUsagePreference).not.toHaveBeenCalled();
  });

  it("answers 413 for a body over the limit", async () => {
    const response = await patch(JSON.stringify({ bio: "x" }), {
      "content-length": String(1024 * 1024),
    });

    expect(response.status).toBe(413);
  });

  it("saves a valid update with Cache-Control: no-store", async () => {
    mocks.updateUsagePreference.mockResolvedValue({
      locale: "en",
      theme: "dark",
      timezone: "UTC",
      projectMode: "hashed",
      publicProfileEnabled: true,
      bio: null,
    });

    const response = await patch(JSON.stringify({ theme: "dark" }));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.updateUsagePreference).toHaveBeenCalledWith("user-1", {
      theme: "dark",
    });
  });

  it("rate limits excessive preference updates with 429", async () => {
    mocks.updateUsagePreference.mockResolvedValue({
      locale: "en",
      theme: "dark",
      timezone: "UTC",
      projectMode: "hashed",
      publicProfileEnabled: true,
      bio: null,
    });

    for (let i = 0; i < USAGE_PREFERENCES_PATCH_RATE_LIMIT.limit; i++) {
      expect((await patch(JSON.stringify({ theme: "dark" }))).status).toBe(200);
    }

    const blocked = await patch(JSON.stringify({ theme: "light" }));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(
      1,
    );
  });
});
