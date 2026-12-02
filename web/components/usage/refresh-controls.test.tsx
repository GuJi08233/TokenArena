// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AUTO_REFRESH_INTERVAL_MS,
  AUTO_REFRESH_STORAGE_KEY,
  RefreshControls,
} from "./refresh-controls";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, number>) =>
    values ? `${key}:${Object.values(values).join(",")}` : key,
}));

vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({
    refresh: mocks.refresh,
  }),
}));

type ActGlobal = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
}

describe("RefreshControls", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    window.localStorage.clear();
    setVisibility("visible");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.clearAllMocks();
    delete (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT;
  });

  function render(props?: {
    lastSyncedAt?: string | null;
    lastSyncedText?: string;
    cliSetupSlot?: React.ReactNode;
  }) {
    act(() => {
      root.render(
        <RefreshControls
          lastSyncedAt={props?.lastSyncedAt}
          lastSyncedText={props?.lastSyncedText ?? "Last synced today"}
          cliSetupSlot={props?.cliSetupSlot}
        />,
      );
    });
  }

  function refreshButton() {
    return container.querySelector(
      'button[aria-label="refresh"]',
    ) as HTMLButtonElement;
  }

  function syncTriggerButton() {
    return container.querySelector("button[title]") as HTMLButtonElement;
  }

  function openSyncPopover() {
    act(() => {
      syncTriggerButton().click();
    });
  }

  function autoSwitch() {
    return document.querySelector('[role="switch"]') as HTMLButtonElement;
  }

  it("refreshes the route when the refresh icon button is clicked", () => {
    render();

    act(() => {
      refreshButton().click();
    });

    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("starts, remembers and stops the interval from the popover switch", () => {
    render();
    openSyncPopover();

    expect(autoSwitch().getAttribute("aria-checked")).toBe("false");

    act(() => {
      autoSwitch().click();
    });

    expect(autoSwitch().getAttribute("aria-checked")).toBe("true");
    expect(window.localStorage.getItem(AUTO_REFRESH_STORAGE_KEY)).toBe("1");

    act(() => {
      vi.advanceTimersByTime(AUTO_REFRESH_INTERVAL_MS * 2);
    });

    expect(mocks.refresh).toHaveBeenCalledTimes(2);

    act(() => {
      autoSwitch().click();
    });
    act(() => {
      vi.advanceTimersByTime(AUTO_REFRESH_INTERVAL_MS * 2);
    });

    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    expect(window.localStorage.getItem(AUTO_REFRESH_STORAGE_KEY)).toBe("0");
  });

  it("restores the stored switch state on mount", () => {
    window.localStorage.setItem(AUTO_REFRESH_STORAGE_KEY, "1");

    render();

    act(() => {
      vi.advanceTimersByTime(AUTO_REFRESH_INTERVAL_MS);
    });

    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("skips ticks while hidden and catches up once the tab is shown", () => {
    window.localStorage.setItem(AUTO_REFRESH_STORAGE_KEY, "1");

    render();
    setVisibility("hidden");

    act(() => {
      vi.advanceTimersByTime(AUTO_REFRESH_INTERVAL_MS * 3);
    });

    expect(mocks.refresh).not.toHaveBeenCalled();

    setVisibility("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("shows the interval hint and opens the CLI setup dialog from the sync popover", () => {
    render({
      lastSyncedAt: new Date().toISOString(),
      cliSetupSlot: <div data-slot="cli-steps">install command</div>,
    });
    openSyncPopover();

    expect(document.body.textContent).toContain(
      `autoRefreshHint:${AUTO_REFRESH_INTERVAL_MS / 1000}`,
    );

    const cliButton = Array.from(document.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("cliSetupAction"),
    ) as HTMLButtonElement;
    expect(cliButton).toBeDefined();

    act(() => {
      cliButton.click();
    });

    expect(document.querySelector('[data-slot="cli-steps"]')).not.toBeNull();
  });
});
