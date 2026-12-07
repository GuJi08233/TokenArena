import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUsageApiKeyByRaw: vi.fn(),
  getUsagePreference: vi.fn(),
}));

vi.mock("@/lib/usage/api-keys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/usage/api-keys")>();
  return {
    ...actual,
    findUsageApiKeyByRaw: mocks.findUsageApiKeyByRaw,
  };
});

vi.mock("@/lib/usage/preferences", () => ({
  getUsagePreference: mocks.getUsagePreference,
}));

import { resetRateLimiters, USAGE_SETTINGS_RATE_LIMIT } from "@/lib/rate-limit";
import { GET } from "./route";

describe("usage settings route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimiters();
    mocks.findUsageApiKeyByRaw.mockResolvedValue({
      id: "key-1",
      userId: "user-1",
    });
    mocks.getUsagePreference.mockResolvedValue({
      projectMode: "hashed",
      projectHashSalt: "salt-123",
      timezone: "UTC",
    });
  });

  it("rejects missing or non-Bearer authorization headers", async () => {
    const responses = await Promise.all(
      [undefined, "ta_raw", "Basic abc", "Bearer "].map((authorization) =>
        GET(
          new Request("https://example.com/api/usage/settings", {
            headers: authorization ? { authorization } : {},
          }),
        ),
      ),
    );

    for (const response of responses) {
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }

    expect(mocks.findUsageApiKeyByRaw).not.toHaveBeenCalled();
  });

  it("returns user settings with Cache-Control: no-store for a valid Bearer API key", async () => {
    const response = await GET(
      new Request("https://example.com/api/usage/settings", {
        headers: { authorization: "Bearer ta_valid" },
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      schemaVersion: 2,
      projectMode: "hashed",
      projectHashSalt: "salt-123",
      timezone: "UTC",
    });
    expect(mocks.findUsageApiKeyByRaw).toHaveBeenCalledWith("ta_valid");
  });

  it("rate limits repeated settings lookups with 429 and Retry-After", async () => {
    for (let i = 0; i < USAGE_SETTINGS_RATE_LIMIT.limit; i++) {
      const response = await GET(
        new Request("https://example.com/api/usage/settings", {
          headers: { authorization: "Bearer ta_valid" },
        }),
      );
      expect(response.status).toBe(200);
    }

    const blocked = await GET(
      new Request("https://example.com/api/usage/settings", {
        headers: { authorization: "Bearer ta_valid" },
      }),
    );
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(
      1,
    );
    expect(blocked.headers.get("cache-control")).toBe("no-store");
  });
});
