// @vitest-environment jsdom

import type * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { UsageSessionRow } from "@/lib/usage/types";
import { SessionDetailDialog } from "./session-detail-dialog";
import { SessionsSection } from "./sessions-section";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations:
    (namespace: string) =>
    (key: string, values?: Record<string, number | string>): string => {
      if (namespace !== "usage.sessions") {
        return key;
      }

      return (
        {
          title: "Sessions",
          description: "Browse usage one session at a time, newest first.",
          count: `${values?.count ?? 0} sessions`,
          empty: "No session data in this range.",
          "table.startedAt": "Started",
          "table.tool": "Tool",
          "table.model": "Model",
          "table.project": "Project",
          "table.device": "Device",
          "table.tokens": "Tokens",
          "table.cost": "Est. Cost",
          "table.input": "Input",
          "table.output": "Output",
          "table.reasoning": "Reasoning",
          "table.cache": "Cache",
          "table.cacheCreation": "Cache write",
          "table.cacheHitRate": "Cache hit rate",
          "pagination.prev": "Previous",
          "pagination.next": "Next",
          "detail.title": "Session Details",
          "detail.openFor": `View details for session started at ${values?.time ?? ""}`,
          "detail.sections.basic": "Basic Info",
          "detail.sections.tokens": "Token Usage",
          "detail.sections.activity": "Cost & Activity",
          "detail.startedAt": "Started",
          "detail.endedAt": "Ended",
          "detail.sessionId": "Session ID",
          "detail.copySessionId": "Copy session ID",
          "detail.copiedSessionId": "Copied session ID",
          "detail.cacheRead": "Cache read",
          "detail.totalTokens": "Total",
          "detail.activeTime": "Active time",
          "detail.totalTime": "Total span",
          "detail.messages": "Messages",
          "detail.userMessages": "User messages",
        }[key] ?? key
      );
    },
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children: React.ReactNode;
  }) =>
    open ? (
      <div data-slot="dialog">
        <button
          type="button"
          data-slot="dialog-close-mock"
          onClick={() => onOpenChange?.(false)}
        >
          Close
        </button>
        {children}
      </div>
    ) : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => (
    <div data-slot="dialog-content">{children}</div>
  ),
  DialogHeader: ({ children }: { children: React.ReactNode }) => (
    <div data-slot="dialog-header">{children}</div>
  ),
  DialogTitle: ({ children }: { children: React.ReactNode }) => (
    <h2 data-slot="dialog-title">{children}</h2>
  ),
  DialogDescription: ({ children }: { children: React.ReactNode }) => (
    <p data-slot="dialog-description">{children}</p>
  ),
}));

const baseSession: UsageSessionRow = {
  id: "session_1",
  sessionHash: "hash_1234567890abcdef",
  source: "snow-app",
  projectKey: "proj_1",
  projectLabel: "TokenArena",
  deviceId: "device_1",
  deviceLabel: "dev-workstation",
  firstMessageAt: "2026-03-27T00:15:00.000Z",
  lastMessageAt: "2026-03-27T01:15:00.000Z",
  durationSeconds: 3600,
  activeSeconds: 2700,
  messageCount: 1200,
  userMessageCount: 45,
  estimatedCostUsd: 1.25,
  totalTokens: 15500,
  inputTokens: 1000,
  outputTokens: 5000,
  reasoningTokens: 1500,
  cachedTokens: 6000,
  cacheCreationTokens: 2000,
  primaryModel: "claude-sonnet-4-20250514",
};

describe("SessionDetailDialog", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & {
        IS_REACT_ACT_ENVIRONMENT?: boolean;
      }
    ).IS_REACT_ACT_ENVIRONMENT = true;

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });

    delete (
      globalThis as typeof globalThis & {
        IS_REACT_ACT_ENVIRONMENT?: boolean;
      }
    ).IS_REACT_ACT_ENVIRONMENT;
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders nothing when closed or session is null", () => {
    act(() => {
      root.render(
        <SessionDetailDialog
          session={baseSession}
          timezone="UTC"
          open={false}
          onOpenChange={vi.fn()}
        />,
      );
    });
    expect(container.querySelector('[data-slot="dialog"]')).toBeNull();

    act(() => {
      root.render(
        <SessionDetailDialog
          session={null}
          timezone="UTC"
          open
          onOpenChange={vi.fn()}
        />,
      );
    });
    expect(container.querySelector('[data-slot="dialog"]')).toBeNull();
  });

  it("renders basic info, token usage, and cost & activity sections", () => {
    act(() => {
      root.render(
        <SessionDetailDialog
          session={baseSession}
          timezone="UTC"
          open
          onOpenChange={vi.fn()}
        />,
      );
    });

    const text = container.textContent ?? "";
    expect(text).toContain("Session Details");
    expect(text).toContain("Snow · claude-sonnet-4-20250514");
    expect(text).toContain("Basic Info");
    expect(text).toContain("TokenArena");
    expect(text).toContain("dev-workstation");
    expect(text).toContain("hash_1234567890abcdef");
    expect(text).toContain("00:15");
    expect(text).toContain("01:15");

    expect(text).toContain("Token Usage");
    expect(text).toContain("1,000");
    expect(text).toContain("5,000");
    expect(text).toContain("1,500");
    expect(text).toContain("6,000");
    expect(text).toContain("2,000");
    expect(text).toContain("15,500");
    expect(text).toContain("Cache hit rate");
    expect(text).toContain("66.7%");

    expect(text).toContain("Cost & Activity");
    expect(text).toContain("$1.25");
    expect(text).toContain("45m");
    expect(text).toContain("1h");
    expect(text).toContain("1,200");
    expect(text).toContain("45");
  });

  it("handles zero reasoning, zero input-side tokens, null cost, and empty primaryModel", () => {
    act(() => {
      root.render(
        <SessionDetailDialog
          session={{
            ...baseSession,
            primaryModel: "",
            estimatedCostUsd: null,
            inputTokens: 0,
            outputTokens: 400,
            reasoningTokens: 0,
            cachedTokens: 0,
            cacheCreationTokens: 0,
            totalTokens: 400,
          }}
          timezone="UTC"
          open
          onOpenChange={vi.fn()}
        />,
      );
    });

    const text = container.textContent ?? "";
    expect(text).toContain("Snow · —");
    expect(text).not.toContain("Reasoning");
    expect(text).not.toContain("Cache hit rate");
    expect(text).toContain("—");
  });

  it("copies the sessionHash to clipboard and updates button aria-label", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    act(() => {
      root.render(
        <SessionDetailDialog
          session={baseSession}
          timezone="UTC"
          open
          onOpenChange={vi.fn()}
        />,
      );
    });

    const copyButton = container.querySelector(
      'button[aria-label="Copy session ID"]',
    ) as HTMLButtonElement | null;
    expect(copyButton).not.toBeNull();

    await act(async () => {
      copyButton?.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith("hash_1234567890abcdef");
    expect(
      container.querySelector('button[aria-label="Copied session ID"]'),
    ).not.toBeNull();
  });

  it("opens from SessionsSection row click and clears when closed", () => {
    act(() => {
      root.render(
        <TooltipProvider>
          <SessionsSection
            sessions={[baseSession]}
            timezone="UTC"
            defaultOpen
          />
        </TooltipProvider>,
      );
    });

    expect(container.querySelector('[data-slot="dialog"]')).toBeNull();

    const trigger = container.querySelector(
      'button[aria-label^="View details for session started at "]',
    ) as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();

    act(() => {
      trigger?.click();
    });

    const dialog = container.querySelector('[data-slot="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("hash_1234567890abcdef");

    const closeButton = container.querySelector(
      'button[data-slot="dialog-close-mock"]',
    ) as HTMLButtonElement | null;
    act(() => {
      closeButton?.click();
    });
    expect(container.querySelector('[data-slot="dialog"]')).toBeNull();

    const row = container.querySelector(
      "tbody tr",
    ) as HTMLTableRowElement | null;
    act(() => {
      row?.click();
    });
    expect(container.querySelector('[data-slot="dialog"]')).not.toBeNull();
  });

  it("resets SessionsSection back to page 1 when the sessions list changes", () => {
    const makeSessions = (prefix: string) =>
      Array.from({ length: 25 }, (_, index) => ({
        ...baseSession,
        id: `${prefix}_${index + 1}`,
        sessionHash: `${prefix}_hash_${index + 1}`,
        projectLabel: `${prefix}-project-${index + 1}`,
      }));

    act(() => {
      root.render(
        <TooltipProvider>
          <SessionsSection
            sessions={makeSessions("first")}
            timezone="UTC"
            defaultOpen
          />
        </TooltipProvider>,
      );
    });

    expect(container.textContent).toContain("first-project-1");
    expect(container.textContent).not.toContain("first-project-21");

    const nextLink = Array.from(container.querySelectorAll("a")).find(
      (anchor) => anchor.textContent?.includes("Next"),
    );
    expect(nextLink).toBeDefined();

    act(() => {
      nextLink?.click();
    });
    expect(container.textContent).toContain("first-project-21");

    act(() => {
      root.render(
        <TooltipProvider>
          <SessionsSection
            sessions={makeSessions("second")}
            timezone="UTC"
            defaultOpen
          />
        </TooltipProvider>,
      );
    });

    expect(container.textContent).toContain("second-project-1");
    expect(container.textContent).not.toContain("second-project-21");
  });
});
