import { describe, expect, it } from "vitest";

import {
  buildAdminUserUsageHref,
  buildUsageHref,
  getAdminUserUsageBasePath,
  toggleFilterValue,
} from "./filter-query";

describe("buildUsageHref", () => {
  it("adds a selected filter while preserving existing params", () => {
    expect(
      buildUsageHref("preset=30d&model=gpt-5.4", {
        source: ["claude-code"],
      }),
    ).toBe("/usage?preset=30d&model=gpt-5.4&source=claude-code");
  });

  it("writes repeated params for multi-select filter arrays", () => {
    expect(
      buildUsageHref("preset=30d&model=old", {
        model: ["gpt-5.4", "claude-sonnet-4", "gpt-5.4"],
      }),
    ).toBe("/usage?preset=30d&model=gpt-5.4&model=claude-sonnet-4");
  });

  it("removes a filter when the selection resets to all", () => {
    expect(
      buildUsageHref("preset=30d&source=claude-code", {
        source: null,
      }),
    ).toBe("/usage?preset=30d");
  });

  it("returns the bare usage path when all params are cleared", () => {
    expect(
      buildUsageHref("source=claude-code", {
        source: null,
      }),
    ).toBe("/usage");
  });

  it("supports custom basePath for admin user dashboards", () => {
    const basePath = getAdminUserUsageBasePath("user_42");
    expect(basePath).toBe("/admin/users/user_42/usage");
    expect(buildUsageHref("preset=30d", { model: ["gpt-5.4"] }, basePath)).toBe(
      "/admin/users/user_42/usage?preset=30d&model=gpt-5.4",
    );
    expect(buildUsageHref("model=gpt-5.4", { model: null }, basePath)).toBe(
      "/admin/users/user_42/usage",
    );
  });
});

describe("buildAdminUserUsageHref", () => {
  it("returns the bare admin user usage route by default", () => {
    expect(buildAdminUserUsageHref("user/with space")).toBe(
      "/admin/users/user%2Fwith%20space/usage",
    );
  });

  it("preserves range params while dropping user-specific filters when switching users", () => {
    expect(
      buildAdminUserUsageHref("user_2", {
        preserveRangeFromSearch:
          "preset=30d&model=gpt-5.4&deviceId=dev-1&apiKeyId=key-1",
      }),
    ).toBe("/admin/users/user_2/usage?preset=30d");

    expect(
      buildAdminUserUsageHref("user_2", {
        preserveRangeFromSearch:
          "preset=custom&from=2026-03-01&to=2026-03-10&projectKey=p1",
      }),
    ).toBe(
      "/admin/users/user_2/usage?preset=custom&from=2026-03-01&to=2026-03-10",
    );

    expect(
      buildAdminUserUsageHref("user_2", {
        preserveRangeFromSearch: "preset=7d&source=codex",
      }),
    ).toBe("/admin/users/user_2/usage");
  });

  it("scopes to an anomaly window with 30-minute end padding and source", () => {
    expect(
      buildAdminUserUsageHref("user_3", {
        from: "2026-04-01T10:00:00.000Z",
        to: "2026-04-01T10:00:00.000Z",
        source: "claude-code",
      }),
    ).toBe(
      "/admin/users/user_3/usage?preset=custom&from=2026-04-01T10%3A00%3A00.000Z&to=2026-04-01T10%3A30%3A00.000Z&source=claude-code",
    );
  });

  it("ignores invalid or inverted anomaly windows while keeping valid source", () => {
    expect(
      buildAdminUserUsageHref("user_3", {
        from: "2026-04-02T10:00:00.000Z",
        to: "2026-04-01T10:00:00.000Z",
        source: "codex",
      }),
    ).toBe("/admin/users/user_3/usage?source=codex");
  });
});

describe("toggleFilterValue", () => {
  it("adds a value when absent and removes it when present", () => {
    expect(toggleFilterValue(undefined, "gpt-5.4")).toEqual(["gpt-5.4"]);
    expect(toggleFilterValue(["gpt-5.4"], "claude-sonnet-4")).toEqual([
      "gpt-5.4",
      "claude-sonnet-4",
    ]);
    expect(
      toggleFilterValue(["gpt-5.4", "claude-sonnet-4"], "gpt-5.4"),
    ).toEqual(["claude-sonnet-4"]);
    expect(toggleFilterValue(["gpt-5.4"], "gpt-5.4")).toBeNull();
  });
});
