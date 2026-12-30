// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageShareCardData } from "@/lib/usage/share-card";
import { UsageShareMenu } from "./usage-share-menu";

const mocks = vi.hoisted(() => ({
  writeText: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("next-intl", () => ({
  useTranslations:
    (namespace: string) => (key: string, values?: Record<string, unknown>) =>
      values
        ? `${namespace}.${key}:${JSON.stringify(values)}`
        : `${namespace}.${key}`,
}));

vi.mock("@/i18n/navigation", () => ({
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("@/lib/annual", () => ({
  getDefaultAnnualSummaryYear: () => 2026,
}));

vi.mock("next/dynamic", () => ({
  default: () =>
    function MockUsageShareDialog({ open }: { open?: boolean }) {
      return open ? <div data-slot="receipt-dialog">Receipt Dialog</div> : null;
    },
}));

vi.mock("@/components/social/share-badges-dialog", () => ({
  ShareBadgesDialog: ({ open }: { open?: boolean }) =>
    open ? <div data-slot="badges-dialog">Badges Dialog</div> : null,
}));

type ActGlobal = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

const sampleShareData = {
  username: "test_user",
  period: "week",
  range: {
    preset: "7d",
    from: "2026-03-19T00:00:00.000Z",
    to: "2026-03-25T23:59:59.999Z",
    timezone: "UTC",
  },
  filters: {},
  totalTokens: 100,
  tokensDelta: 10,
  estimatedCostUsd: 1,
  activeSeconds: 60,
  totalSeconds: 120,
  sessions: 1,
  messages: 4,
  composition: {
    inputShare: 0.5,
    outputShare: 0.5,
    reasoningShare: 0,
    cacheShare: 0,
    cacheCreationShare: 0,
  },
  leaders: { model: null, tool: null, project: null },
  diversity: { models: 1, tools: 1, projects: 1 },
  persona: "steady_builder",
  insight: { kind: "active_time", seconds: 60 },
  trend: [],
  modelUsage: [],
} satisfies UsageShareCardData;

describe("UsageShareMenu", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: mocks.writeText },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
    delete (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT;
  });

  function renderMenu(props?: {
    usageReportShareData?: UsageShareCardData | null;
    heatmapMarkdown?: string | null;
  }) {
    act(() => {
      root.render(
        <UsageShareMenu
          username="test_user"
          publicProfileEnabled
          appUrl="https://token.yishiguji.com"
          usageReportShareData={
            props?.usageReportShareData === undefined
              ? sampleShareData
              : props.usageReportShareData
          }
          heatmapMarkdown={
            props?.heatmapMarkdown === undefined
              ? "![Activity](https://example.com/a.svg)"
              : props.heatmapMarkdown
          }
        />,
      );
    });
  }

  function buttonContaining(text: string) {
    return Array.from(document.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes(text),
    ) as HTMLButtonElement;
  }

  it("opens receipt and badge dialogs and copies activity markdown", async () => {
    renderMenu();

    act(() => {
      buttonContaining("usage.filters.share").click();
    });

    expect(buttonContaining("usage.share.title")).toBeDefined();
    expect(buttonContaining("usage.badges.title")).toBeDefined();
    expect(
      buttonContaining("social.profile.copyHeatmapMarkdown"),
    ).toBeDefined();

    await act(async () => {
      buttonContaining("social.profile.copyHeatmapMarkdown").click();
    });
    expect(mocks.writeText).toHaveBeenCalledWith(
      "![Activity](https://example.com/a.svg)",
    );

    act(() => {
      buttonContaining("usage.share.title").click();
    });
    expect(
      document.querySelector('[data-slot="receipt-dialog"]'),
    ).not.toBeNull();

    act(() => {
      buttonContaining("usage.filters.share").click();
    });
    act(() => {
      buttonContaining("usage.badges.title").click();
    });
    expect(
      document.querySelector('[data-slot="badges-dialog"]'),
    ).not.toBeNull();
  });

  it("hides receipt and markdown actions when unavailable", () => {
    renderMenu({ usageReportShareData: null, heatmapMarkdown: null });

    act(() => {
      buttonContaining("usage.filters.share").click();
    });

    expect(buttonContaining("usage.share.title")).toBeUndefined();
    expect(buttonContaining("usage.badges.title")).toBeDefined();
    expect(
      buttonContaining("social.profile.copyHeatmapMarkdown"),
    ).toBeUndefined();
    const annualLink = document.querySelector('a[href="/annual/2026"]');
    expect(annualLink).not.toBeNull();
    expect(annualLink?.textContent).toContain("usage.share.annualSummary");
  });
});
