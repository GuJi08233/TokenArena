// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnnualSummaryData } from "@/lib/annual/types";
import { AnnualShareStudio } from "./annual-share-studio";

const mocks = vi.hoisted(() => ({
  toPng: vi.fn().mockResolvedValue("data:image/png;base64,AAAA"),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  writeText: vi.fn().mockResolvedValue(undefined),
  writeClipboard: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("html-to-image", () => ({
  toPng: mocks.toPng,
}));

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}));

vi.mock("next-intl", () => ({
  useTranslations:
    (namespace: string) =>
    (key: string, values?: Record<string, string | number>) => {
      if (!values) {
        return `${namespace}.${key}`;
      }
      const suffix = Object.entries(values)
        .map(([k, v]) => `${k}=${v}`)
        .join(",");
      return `${namespace}.${key}(${suffix})`;
    },
}));

vi.mock("next/image", () => ({
  default: ({ src, alt }: { src: string; alt: string }) => (
    <span data-mock-image={src} data-alt={alt} />
  ),
}));

vi.mock("react-qr-code", () => ({
  default: ({ value }: { value: string }) => (
    <svg data-testid="qr-code" data-value={value} />
  ),
}));

vi.mock("@/i18n/navigation", () => ({
  Link: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children: ReactNode;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

type ActGlobal = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

const sampleSummary: AnnualSummaryData = {
  year: 2026,
  generatedAt: "2026-12-30T12:00:00.000Z",
  isYearInProgress: true,
  totalDaysInYear: 365,
  elapsedDays: 364,
  availableYears: [2026],
  hasData: true,
  user: {
    id: "u1",
    username: "linus_dev",
    name: "Linus",
    image: null,
    bio: null,
    publicProfileEnabled: true,
  },
  totals: {
    totalTokens: 54_000_000,
    inputTokens: 20_000_000,
    outputTokens: 12_000_000,
    reasoningTokens: 6_000_000,
    cachedTokens: 14_000_000,
    cacheCreationTokens: 2_000_000,
    estimatedCostUsd: 185.2,
    activeDays: 144,
    activeRatio: 0.395,
    totalActiveSeconds: 210_000,
    totalSessions: 210,
    totalMessages: 1900,
    totalUserMessages: 740,
    cacheHitRate: 0.389,
    reasoningShare: 0.111,
    outputShare: 0.222,
  },
  streaks: {
    longestStreak: 17,
    longestStreakStart: "2026-06-01",
    longestStreakEnd: "2026-06-17",
    currentStreak: 3,
    firstActiveDate: "2026-01-08",
    lastActiveDate: "2026-12-30",
  },
  peakDay: {
    date: "2026-09-09",
    totalTokens: 2_400_000,
    activeSeconds: 18_000,
    sessions: 7,
  },
  peakMonth: { month: 9, totalTokens: 11_000_000, activeDays: 22 },
  monthly: Array.from({ length: 12 }, (_, idx) => ({
    month: idx + 1,
    totalTokens: (idx + 1) * 500_000,
    activeDays: 12,
    activeSeconds: 18_000,
    estimatedCostUsd: 15,
  })),
  heatmap: [{ date: "2026-09-09", totalTokens: 2_400_000, level: 4 }],
  topModels: [
    {
      model: "claude-opus-4-1",
      source: "claude-code",
      totalTokens: 32_000_000,
      share: 0.59,
      estimatedCostUsd: 120,
    },
  ],
  topTools: [
    {
      source: "claude-code",
      label: "Claude Code",
      totalTokens: 36_000_000,
      share: 0.67,
      estimatedCostUsd: 130,
    },
  ],
  distinctModelCount: 3,
  distinctToolCount: 2,
  rhythm: {
    hourly: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      totalTokens: hour === 21 ? 7_000_000 : 1_000_000,
    })),
    peakHour: 21,
    chronotype: "evening_sprinter",
    weekendShare: 0.28,
  },
  ranking: {
    globalRank: 25,
    totalRankedUsers: 900,
    topPercentile: 2.8,
  },
  arena: {
    level: 5,
    totalScore: 3400,
    achievementsUnlockedInYear: 6,
    highlightedAchievements: [],
  },
  persona: "polyglot_conductor",
  comparisons: {
    novelEquivalents: 41.5,
    codeLinesEstimated: 810_000,
    cacheSavedTokens: 14_000_000,
  },
};

describe("AnnualShareStudio", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal(
      "ClipboardItem",
      class MockClipboardItem {
        data: Record<string, Blob>;
        constructor(data: Record<string, Blob>) {
          this.data = data;
        }
      },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        blob: async () => new Blob(["png"], { type: "image/png" }),
      }),
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: mocks.writeText,
        write: mocks.writeClipboard,
      },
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
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    delete (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT;
  });

  function buttonWithText(text: string) {
    return Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes(text),
    ) as HTMLButtonElement;
  }

  it("switches templates, themes, privacy switches, and executes download/copy/share actions", async () => {
    const onThemeChange = vi.fn();
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    act(() => {
      root.render(
        <AnnualShareStudio
          summary={sampleSummary}
          isOwner
          theme="newyear"
          onThemeChange={onThemeChange}
          locale="en"
          appOrigin="https://token.example.com"
        />,
      );
    });

    // Switch template to receipt
    act(() => {
      buttonWithText("annual.templates.receipt").click();
    });
    expect(container.querySelector('[data-template="receipt"]')).not.toBeNull();

    // Switch theme
    act(() => {
      buttonWithText("annual.themes.obsidian").click();
    });
    expect(onThemeChange).toHaveBeenCalledWith("obsidian");

    // Toggle privacy switches
    const hideCostSwitch = container.querySelector(
      "#annual-privacy-hide-cost",
    ) as HTMLButtonElement;
    const hideUserSwitch = container.querySelector(
      "#annual-privacy-hide-username",
    ) as HTMLButtonElement;
    act(() => {
      hideCostSwitch.click();
      hideUserSwitch.click();
    });
    expect(container.textContent).not.toContain("linus_dev");
    expect(container.textContent).not.toContain("$185.20");

    // Download PNG
    await act(async () => {
      buttonWithText("annual.share.downloadPng").click();
    });
    expect(mocks.toPng).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "annual.share.status.downloaded",
    );

    // Copy PNG
    await act(async () => {
      buttonWithText("annual.share.copyPng").click();
    });
    expect(mocks.writeClipboard).toHaveBeenCalledTimes(1);
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "annual.share.status.copiedImage",
    );

    // Copy Share Link
    await act(async () => {
      buttonWithText("annual.share.copyLink").click();
    });
    expect(mocks.writeText).toHaveBeenCalledWith(
      "https://token.example.com/en/u/linus_dev/annual/2026?theme=newyear",
    );
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "annual.share.status.copiedLink",
    );

    // Copy README Markdown Embed
    await act(async () => {
      buttonWithText("annual.share.copyMarkdown").click();
    });
    expect(mocks.writeText).toHaveBeenCalledWith(
      "[![annual.share.markdownAlt(username=linus_dev,year=2026)](https://token.example.com/en/u/linus_dev/annual/2026/card.svg?theme=newyear)](https://token.example.com/en/u/linus_dev/annual/2026?theme=newyear)",
    );

    // X intent link
    const xLink = Array.from(container.querySelectorAll("a")).find((anchor) =>
      anchor
        .getAttribute("href")
        ?.startsWith("https://twitter.com/intent/tweet"),
    );
    expect(xLink).toBeDefined();
    expect(xLink?.getAttribute("target")).toBe("_blank");

    clickSpy.mockRestore();
  });

  it("shows private profile notice for owners with disabled public profile and handles export failure", async () => {
    mocks.toPng.mockRejectedValueOnce(new Error("canvas blocked"));

    const privateSummary: AnnualSummaryData = {
      ...sampleSummary,
      user: { ...sampleSummary.user, publicProfileEnabled: false },
    };

    act(() => {
      root.render(
        <AnnualShareStudio
          summary={privateSummary}
          isOwner
          theme="indigo"
          onThemeChange={vi.fn()}
          locale="en"
          appOrigin="https://token.example.com"
        />,
      );
    });

    expect(container.textContent).toContain(
      "annual.share.privateProfileNotice",
    );
    const settingsLink = container.querySelector('a[href="/settings"]');
    expect(settingsLink).not.toBeNull();

    await act(async () => {
      buttonWithText("annual.share.downloadPng").click();
    });
    expect(mocks.toastError).toHaveBeenCalledWith("annual.share.status.failed");
  });
});
