// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UsageFilterOptions, UsageFilters } from "@/lib/usage/types";
import { FiltersBar } from "./filters-bar";

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  refresh: vi.fn(),
  searchParams: new URLSearchParams(
    "preset=custom&from=2026-03-26&to=2026-03-27",
  ),
}));

vi.mock("next-intl", () => ({
  useTranslations:
    () => (key: string, values?: Record<string, string | number>) =>
      values ? `${key}:${Object.values(values).join(",")}` : key,
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => mocks.searchParams,
}));

vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({
    replace: mocks.replace,
    refresh: mocks.refresh,
  }),
}));

type ActGlobal = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

const emptyOptions: UsageFilterOptions = {
  apiKeys: [],
  devices: [],
  sources: [],
  models: [],
  projects: [],
};

const populatedOptions: UsageFilterOptions = {
  apiKeys: [],
  devices: [],
  sources: [{ value: "codex", label: "codex" }],
  models: [
    { value: "gpt-5.4", label: "GPT-5.4" },
    { value: "claude-sonnet-4", label: "Claude Sonnet 4" },
  ],
  projects: [{ value: "proj-1", label: "TokenArena" }],
};

function setInputValue(input: HTMLInputElement, value: string) {
  const valueSetter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  valueSetter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function buttonByText(text: string) {
  return Array.from(document.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === text,
  ) as HTMLButtonElement;
}

function buttonContaining(text: string) {
  return Array.from(document.querySelectorAll("button")).find((button) =>
    button.textContent?.includes(text),
  ) as HTMLButtonElement;
}

function hrefParams(href: string) {
  return new URL(href, "http://localhost").searchParams;
}

describe("FiltersBar", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.searchParams = new URLSearchParams(
      "preset=custom&from=2026-03-26&to=2026-03-27",
    );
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

  function render(overrides?: {
    preset?: "1d" | "7d" | "30d" | "custom";
    filters?: UsageFilters;
    options?: UsageFilterOptions;
    lastSyncedAt?: string | null;
    basePath?: string;
    adminSlot?: ReactNode;
  }) {
    act(() => {
      root.render(
        <FiltersBar
          basePath={overrides?.basePath}
          preset={overrides?.preset ?? "custom"}
          range={{
            // 2026-03-26 00:00 up to 2026-03-28 00:00 in Asia/Shanghai.
            from: "2026-03-25T16:00:00.000Z",
            to: "2026-03-27T15:59:59.999Z",
            timezone: "Asia/Shanghai",
          }}
          filters={overrides?.filters ?? {}}
          options={overrides?.options ?? emptyOptions}
          lastSyncedAt={overrides?.lastSyncedAt}
          lastSyncedText="synced"
          adminSlot={overrides?.adminSlot}
        />,
      );
    });
  }

  function openCustomRange() {
    act(() => {
      buttonByText("03/26 – 03/27").click();
    });

    return {
      from: document.getElementById("custom-from") as HTMLInputElement,
      to: document.getElementById("custom-to") as HTMLInputElement,
      apply: buttonByText("apply"),
    };
  }

  it("renders segmented presets, custom date label, and compact refresh controls", () => {
    render();

    expect(buttonByText("today")).toBeDefined();
    expect(buttonByText("preset7d")).toBeDefined();
    expect(buttonByText("preset30d")).toBeDefined();
    expect(buttonByText("03/26 – 03/27")).toBeDefined();
    expect(container.textContent).toContain("synced");
    expect(
      container.querySelector('button[aria-label="refresh"]'),
    ).not.toBeNull();
  });

  it("opens the custom range with the resolved edges to the minute", () => {
    render();

    const { from, to } = openCustomRange();

    expect(from.type).toBe("datetime-local");
    expect(to.type).toBe("datetime-local");
    expect(from.value).toBe("2026-03-26T00:00");
    expect(to.value).toBe("2026-03-28T00:00");
    expect(document.body.textContent).toContain(
      "customRangeDescription:Asia/Shanghai",
    );
  });

  it("applies a wall-clock range through the URL", () => {
    render();

    const { from, to, apply } = openCustomRange();

    act(() => {
      setInputValue(from, "2026-03-26T10:00");
    });
    act(() => {
      setInputValue(to, "2026-03-26T18:00");
    });

    expect(apply.disabled).toBe(false);

    act(() => {
      apply.click();
    });

    expect(mocks.replace).toHaveBeenCalledTimes(1);

    const href = mocks.replace.mock.calls[0][0] as string;
    const params = hrefParams(href);

    expect(new URL(href, "http://localhost").pathname).toBe("/usage");
    expect(params.get("preset")).toBe("custom");
    expect(params.get("from")).toBe("2026-03-26T10:00");
    expect(params.get("to")).toBe("2026-03-26T18:00");
  });

  it("refuses an end that is not after the start", () => {
    render();

    const { from, to, apply } = openCustomRange();

    act(() => {
      setInputValue(from, "2026-03-26T18:00");
    });
    act(() => {
      setInputValue(to, "2026-03-26T18:00");
    });

    expect(apply.disabled).toBe(true);

    act(() => {
      apply.click();
    });

    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("drops the custom edges when a preset is chosen", () => {
    render();

    act(() => {
      buttonByText("today").click();
    });

    const params = hrefParams(mocks.replace.mock.calls[0][0] as string);

    expect(params.get("preset")).toBe("1d");
    expect(params.get("from")).toBeNull();
    expect(params.get("to")).toBeNull();
  });

  it("supports searching and multi-selecting options inside the faceted filter popover", () => {
    mocks.searchParams = new URLSearchParams("preset=30d");
    render({ preset: "30d", options: populatedOptions });

    act(() => {
      buttonContaining("filters").click();
    });

    // Empty dimensions (devices, keys) are hidden from the rail.
    expect(document.body.textContent).not.toContain("devices");
    expect(document.body.textContent).not.toContain("keys");
    expect(document.body.textContent).toContain("models");
    expect(document.body.textContent).toContain("projects");

    const searchInput = document.querySelector(
      'input[placeholder="searchPlaceholder"]',
    ) as HTMLInputElement;
    act(() => {
      setInputValue(searchInput, "sonnet");
    });
    expect(document.body.textContent).toContain("Claude Sonnet 4");
    expect(document.body.textContent).not.toContain("GPT-5.4");

    act(() => {
      setInputValue(searchInput, "");
    });

    const optionsList = Array.from(
      document.querySelectorAll('[role="option"]'),
    ) as HTMLButtonElement[];
    expect(optionsList).toHaveLength(2);

    act(() => {
      optionsList[0].click();
      optionsList[1].click();
    });

    act(() => {
      buttonByText("apply").click();
    });

    expect(mocks.replace).toHaveBeenCalledTimes(1);
    const params = hrefParams(mocks.replace.mock.calls[0][0] as string);
    expect(params.get("preset")).toBe("30d");
    expect(params.getAll("model")).toEqual(["gpt-5.4", "claude-sonnet-4"]);
  });

  it("removes a single multi-select chip or clears all active filters", () => {
    mocks.searchParams = new URLSearchParams(
      "model=gpt-5.4&model=claude-sonnet-4&source=codex",
    );
    render({
      preset: "7d",
      options: populatedOptions,
      filters: {
        model: ["gpt-5.4", "claude-sonnet-4"],
        source: ["codex"],
      },
    });

    act(() => {
      buttonContaining("GPT-5.4").click();
    });

    const firstParams = hrefParams(mocks.replace.mock.calls[0][0] as string);
    expect(firstParams.getAll("model")).toEqual(["claude-sonnet-4"]);
    expect(firstParams.getAll("source")).toEqual(["codex"]);

    act(() => {
      buttonByText("clearAll").click();
    });

    const clearedHref = mocks.replace.mock.calls[1][0] as string;
    expect(clearedHref).toBe("/usage");
  });

  it("targets custom basePath and renders optional adminSlot", () => {
    mocks.searchParams = new URLSearchParams("preset=7d&source=codex");
    render({
      preset: "7d",
      basePath: "/admin/users/user-9/usage",
      options: populatedOptions,
      filters: { source: ["codex"] },
      adminSlot: <div data-slot="admin-switcher">Inspect User</div>,
    });

    expect(container.textContent).toContain("Inspect User");

    act(() => {
      buttonByText("preset30d").click();
    });

    expect(mocks.replace).toHaveBeenCalledWith(
      "/admin/users/user-9/usage?source=codex&preset=30d",
    );
  });
});
