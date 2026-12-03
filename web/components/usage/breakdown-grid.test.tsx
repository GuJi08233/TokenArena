import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { UsageBreakdowns } from "@/lib/usage/types";
import { BreakdownGrid } from "./breakdown-grid";

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  searchParams: new URLSearchParams("preset=7d"),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => mocks.searchParams,
}));

vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({
    replace: mocks.replace,
  }),
}));

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations:
    (namespace: string) =>
    (key: string, values?: Record<string, number>): string => {
      if (namespace === "usage.breakdowns") {
        return (
          {
            title: "Breakdowns",
            description:
              "Break down usage by device, tool, model, and project.",
            devicesProjectsTitle: "Devices & Projects",
            devicesProjectsDescription:
              "Break down usage by device and project.",
            filteredBadge: `${values?.count ?? 0} selected`,
            clickToFilter: "Click bar to filter",
            clickToRemoveFilter: "Click bar to remove filter",
            "views.tokens": "Total Tokens",
            "views.cost": "Est. Cost",
            "summary.tokens": "Tokens",
            "summary.cost": "Cost",
            "summary.totalTime": "Time",
            "tabs.devices": "Devices",
            "tabs.tools": "Tools",
            "tabs.models": "Models",
            "tabs.projects": "Projects",
            "rankedBy.totalTokens": "Ranked by total tokens",
            "rankedBy.sessions": "Ranked by sessions",
            "rankedBy.messages": "Ranked by messages",
            "empty.devices": "No device data in this range.",
            "empty.tools": "No tool data in this range.",
            "empty.models": "No model data in this range.",
            "empty.projects": "No project data in this range.",
            emptyCost: "No priced usage in this range.",
            others: "Others",
          }[key] ?? key
        );
      }

      if (namespace === "usage.breakdowns.table") {
        return (
          {
            totalTokens: "Total Tokens",
            estimatedCost: "Est. Cost",
            totalTime: "Total Time",
            sessions: "Sessions",
            messages: "Messages",
            share: "Share",
          }[key] ?? key
        );
      }

      return key;
    },
}));

describe("BreakdownGrid", () => {
  const breakdowns: UsageBreakdowns = {
    devices: [],
    tools: [
      {
        key: "claude-code",
        name: "Claude Code",
        totalTokens: 50,
        inputTokens: 20,
        outputTokens: 20,
        reasoningTokens: 5,
        cachedTokens: 5,
        cacheCreationTokens: 0,
        estimatedCostUsd: 10.5,
        activeSeconds: 0,
        totalSeconds: 1800,
        sessions: 3,
        messages: 15,
        userMessages: 8,
        share: 50 / 155,
      },
      {
        key: "cursor",
        name: "Cursor",
        totalTokens: 40,
        inputTokens: 18,
        outputTokens: 17,
        reasoningTokens: 3,
        cachedTokens: 2,
        cacheCreationTokens: 0,
        estimatedCostUsd: 8.25,
        activeSeconds: 0,
        totalSeconds: 1200,
        sessions: 2,
        messages: 11,
        userMessages: 6,
        share: 40 / 155,
      },
    ],
    models: [
      {
        key: "gpt-5",
        name: "gpt-5",
        totalTokens: 80,
        inputTokens: 40,
        outputTokens: 30,
        reasoningTokens: 5,
        cachedTokens: 5,
        cacheCreationTokens: 0,
        estimatedCostUsd: 12.5,
        activeSeconds: 0,
        totalSeconds: 0,
        sessions: 0,
        messages: 0,
        userMessages: 0,
        share: 0.8,
      },
    ],
    projects: [
      {
        key: "proj_1",
        name: "tokenarena",
        totalTokens: 120,
        inputTokens: 55,
        outputTokens: 50,
        reasoningTokens: 10,
        cachedTokens: 5,
        cacheCreationTokens: 0,
        estimatedCostUsd: 16.25,
        activeSeconds: 0,
        totalSeconds: 3600,
        sessions: 4,
        messages: 18,
        userMessages: 10,
        share: 1,
      },
    ],
  };

  it("can be collapsed with defaultOpen={false}", () => {
    const markup = renderToStaticMarkup(
      <BreakdownGrid breakdowns={breakdowns} defaultOpen={false} />,
    );

    expect(markup).toContain("Breakdowns");
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).not.toContain("Devices");
    expect(markup).not.toContain("md:grid-cols-2");
  });

  it("renders a 2x2 chart layout with a single section-level toggle and filter badges", () => {
    const markup = renderToStaticMarkup(
      <BreakdownGrid
        breakdowns={breakdowns}
        activeFilters={{ model: ["gpt-5"], source: ["claude-code", "cursor"] }}
      />,
    );

    expect(markup).toContain("Breakdowns");
    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toContain("md:grid-cols-2");
    expect(markup.match(/>Total Tokens<\/button>/g) ?? []).toHaveLength(1);
    expect(markup.match(/>Est\. Cost<\/button>/g) ?? []).toHaveLength(1);
    expect(markup).toContain("1 selected");
    expect(markup).toContain("2 selected");
    expect(markup).toContain("Devices");
    expect(markup).toContain("Tools");
    expect(markup).toContain("Models");
    expect(markup).toContain("Projects");
    expect(markup).toContain("No device data in this range.");
    expect(markup).not.toContain("<table");
  });

  it("can switch the charts to estimated cost mode", () => {
    const markup = renderToStaticMarkup(
      <BreakdownGrid
        breakdowns={breakdowns}
        defaultOpen
        defaultMetricView="cost"
      />,
    );

    expect(
      markup.match(/data-variant="ghost"[^>]*>Total Tokens<\/button>/g) ?? [],
    ).toHaveLength(1);
    expect(
      markup.match(/data-variant="secondary"[^>]*>Est\. Cost<\/button>/g) ?? [],
    ).toHaveLength(1);
    expect(markup).not.toContain("No priced usage in this range.");
  });

  it("can scope the breakdown grid to devices and projects only", () => {
    const markup = renderToStaticMarkup(
      <BreakdownGrid
        breakdowns={breakdowns}
        dimensions={["devices", "projects"]}
      />,
    );

    expect(markup).toContain("Devices &amp; Projects");
    expect(markup).toContain("Devices");
    expect(markup).toContain("Projects");
    expect(markup).not.toContain(">Tools<");
    expect(markup).not.toContain(">Models<");
  });
});
