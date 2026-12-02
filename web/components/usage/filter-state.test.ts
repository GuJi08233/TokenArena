import { describe, expect, it } from "vitest";

import type { UsageFilterOptions, UsageFilters } from "@/lib/usage/types";

import {
  formatCustomRangeButtonLabel,
  getActiveFilterChips,
  getFilterDimensionOptions,
  getFilterMeta,
  hasActiveDashboardState,
} from "./filter-state";

const options: UsageFilterOptions = {
  apiKeys: [
    { id: "key_1", name: "Personal Mac", status: "active" },
    { id: "key_2", name: "CI", status: "active" },
  ],
  devices: [
    { value: "device_1", label: "MacBook Pro" },
    { value: "device_2", label: "Studio" },
  ],
  sources: [
    { value: "claude-code", label: "Claude Code" },
    { value: "codex", label: "Codex" },
  ],
  models: [
    { value: "gpt-5.4", label: "GPT-5.4" },
    { value: "claude-sonnet-4", label: "Claude Sonnet 4" },
  ],
  projects: [
    { value: "project_1", label: "Project A" },
    { value: "project_2", label: "Project B" },
  ],
};

describe("usage filter state helpers", () => {
  it("treats the default 7d state as not resettable", () => {
    expect(hasActiveDashboardState("7d", {})).toBe(false);
  });

  it("treats non-default presets as resettable", () => {
    expect(hasActiveDashboardState("30d", {})).toBe(true);
  });

  it("treats selected filters as resettable", () => {
    expect(hasActiveDashboardState("7d", { source: ["claude-code"] })).toBe(
      true,
    );
  });

  it("returns active chips across multi-select dimensions with human labels", () => {
    const filters: UsageFilters = {
      apiKeyId: ["key_1"],
      source: ["claude-code"],
      model: ["gpt-5.4", "claude-sonnet-4"],
    };

    expect(getActiveFilterChips(filters, options)).toEqual({
      visible: [
        { key: "model", label: "GPT-5.4", value: "gpt-5.4" },
        { key: "model", label: "Claude Sonnet 4", value: "claude-sonnet-4" },
        { key: "source", label: "Claude Code", value: "claude-code" },
        { key: "apiKeyId", label: "Personal Mac", value: "key_1" },
      ],
      hiddenCount: 0,
      totalCount: 4,
    });
  });

  it("marks selected values outside the current range options", () => {
    const chips = getActiveFilterChips(
      { model: ["legacy-model"], source: ["snow"] },
      options,
    );

    expect(chips.visible).toEqual([
      {
        key: "model",
        label: "legacy-model",
        value: "legacy-model",
        outOfRange: true,
      },
      {
        key: "source",
        label: "Snow",
        value: "snow",
        outOfRange: true,
      },
    ]);

    expect(
      getFilterDimensionOptions("model", options, ["legacy-model"]),
    ).toEqual([
      { value: "legacy-model", label: "legacy-model", outOfRange: true },
      { value: "gpt-5.4", label: "GPT-5.4" },
      { value: "claude-sonnet-4", label: "Claude Sonnet 4" },
    ]);
  });

  it("collapses chips beyond a finite visible limit", () => {
    const filters: UsageFilters = {
      apiKeyId: ["key_1"],
      deviceId: ["device_1"],
      source: ["claude-code"],
      model: ["gpt-5.4"],
      projectKey: ["project_1"],
    };

    expect(getActiveFilterChips(filters, options, 3)).toEqual({
      visible: [
        { key: "model", label: "GPT-5.4", value: "gpt-5.4" },
        { key: "projectKey", label: "Project A", value: "project_1" },
        { key: "source", label: "Claude Code", value: "claude-code" },
      ],
      hiddenCount: 2,
      totalCount: 5,
    });
  });

  it("formats compact custom range button labels", () => {
    expect(
      formatCustomRangeButtonLabel(
        "2026-03-25T16:00:00.000Z",
        "2026-03-27T15:59:59.999Z",
        "Asia/Shanghai",
      ),
    ).toBe("03/26 – 03/27");

    expect(
      formatCustomRangeButtonLabel(
        "2026-03-26T02:00:00.000Z",
        "2026-03-26T09:59:59.999Z",
        "Asia/Shanghai",
      ),
    ).toBe("03/26 10:00–18:00");
  });

  it("returns semantic metadata for each filter type", () => {
    expect(getFilterMeta("apiKeyId")).toEqual({
      icon: "key",
      shortLabel: "Keys",
    });
    expect(getFilterMeta("deviceId")).toEqual({
      icon: "device",
      shortLabel: "Devices",
    });
    expect(getFilterMeta("source")).toEqual({
      icon: "tool",
      shortLabel: "Tools",
    });
    expect(getFilterMeta("model")).toEqual({
      icon: "model",
      shortLabel: "Models",
    });
    expect(getFilterMeta("projectKey")).toEqual({
      icon: "project",
      shortLabel: "Projects",
    });
  });
});
