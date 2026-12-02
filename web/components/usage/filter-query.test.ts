import { describe, expect, it } from "vitest";

import { buildUsageHref, toggleFilterValue } from "./filter-query";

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
