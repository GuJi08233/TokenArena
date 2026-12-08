import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdminApiSession: vi.fn(),
  getAdminSettingsView: vi.fn(),
  saveSystemSettings: vi.fn(),
  invalidateAuthInstanceCache: vi.fn(),
}));

vi.mock("@/lib/admin-auth", () => ({
  requireAdminApiSession: mocks.requireAdminApiSession,
}));

vi.mock("@/lib/auth", () => ({
  invalidateAuthInstanceCache: mocks.invalidateAuthInstanceCache,
}));

vi.mock("@/lib/system-settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/system-settings")>();
  return {
    ...actual,
    getAdminSettingsView: mocks.getAdminSettingsView,
    saveSystemSettings: mocks.saveSystemSettings,
  };
});

import { GET, PATCH } from "./route";

describe("admin settings route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdminApiSession.mockResolvedValue({
      ok: true,
      session: {
        user: {
          id: "admin-1",
          email: "admin@example.com",
          username: "admin",
        },
      },
    });
    mocks.getAdminSettingsView.mockResolvedValue({
      "auth.mode": {
        key: "auth.mode",
        isSecret: false,
        value: "self-hosted",
        source: "default",
      },
    });
    mocks.saveSystemSettings.mockResolvedValue(undefined);
  });

  it("returns 401 when unauthenticated on GET", async () => {
    mocks.requireAdminApiSession.mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json(
        { error: "UNAUTHORIZED" },
        { status: 401, headers: { "Cache-Control": "no-store" } },
      ),
    });

    const response = await GET(
      new Request("https://arena.example/api/admin/settings"),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.getAdminSettingsView).not.toHaveBeenCalled();
  });

  it("returns masked settings view and callbackBaseUrl on GET", async () => {
    const response = await GET(
      new Request("https://arena.example/api/admin/settings"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body.settings["auth.mode"].value).toBe("self-hosted");
    expect(typeof body.callbackBaseUrl).toBe("string");
  });

  it("rejects unknown setting keys on PATCH", async () => {
    const response = await PATCH(
      new Request("https://arena.example/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          settings: {
            "unknown.key": "value",
          },
        }),
      }),
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body.error).toBe("UNKNOWN_SETTING_KEY");
    expect(mocks.saveSystemSettings).not.toHaveBeenCalled();
  });

  it("validates auth.mode, moderation.mode, threshold, and minVotes on PATCH", async () => {
    const invalidCases = [
      { "auth.mode": "invalid" },
      { "moderation.mode": "block" },
      { "moderation.quarantineThreshold": "0.2" },
      { "moderation.quarantineThreshold": "1.2" },
      { "moderation.minVotes": "0" },
      { "moderation.minVotes": "6" },
      { "moderation.autoArchiveDays": "0" },
      { "moderation.autoArchiveDays": "91" },
      { "pricing.ai.enabled": "yes" },
      { "pricing.ai.minConfidence": "0.3" },
      { "pricing.ai.minVotes": "0" },
      { "pricing.ai.apiBaseUrl": "ftp://invalid.example" },
    ];

    for (const payload of invalidCases) {
      const response = await PATCH(
        new Request("https://arena.example/api/admin/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ settings: payload }),
        }),
      );

      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.json();
      expect(body.error).toBe("INVALID_SETTING_VALUE");
    }

    expect(mocks.saveSystemSettings).not.toHaveBeenCalled();
  });

  it("saves valid settings and returns refreshed view on PATCH", async () => {
    const response = await PATCH(
      new Request("https://arena.example/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          settings: {
            "auth.mode": "production",
            "moderation.mode": "enforce",
            "moderation.quarantineThreshold": "0.85",
            "moderation.minVotes": "2",
          },
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.saveSystemSettings).toHaveBeenCalledWith(
      {
        "auth.mode": "production",
        "moderation.mode": "enforce",
        "moderation.quarantineThreshold": "0.85",
        "moderation.minVotes": "2",
      },
      "admin-1",
    );
    expect(mocks.getAdminSettingsView).toHaveBeenCalledTimes(1);
  });
});
