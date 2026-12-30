// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AnnualNewYearBanner,
  getAnnualBannerStorageKey,
} from "./annual-new-year-banner";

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

describe("AnnualNewYearBanner", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    window.localStorage.clear();
    vi.clearAllMocks();
    delete (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT;
  });

  it("renders the New Year CTA link for the target year and dismisses cleanly", () => {
    act(() => {
      root.render(<AnnualNewYearBanner year={2026} />);
    });

    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("/annual/2026");
    expect(container.textContent).toContain("annual.banner.title(year=2026)");
    expect(container.textContent).toContain("annual.banner.cta(year=2026)");

    const dismissButton = container.querySelector(
      'button[aria-label="annual.banner.dismiss"]',
    ) as HTMLButtonElement;
    expect(dismissButton).not.toBeNull();

    act(() => {
      dismissButton.click();
    });

    expect(window.localStorage.getItem(getAnnualBannerStorageKey(2026))).toBe(
      "1",
    );
    expect(container.innerHTML).toBe("");
  });

  it("stays hidden when already dismissed for the same year, but shows for another year", () => {
    window.localStorage.setItem(getAnnualBannerStorageKey(2026), "1");

    act(() => {
      root.render(<AnnualNewYearBanner year={2026} />);
    });
    expect(container.innerHTML).toBe("");

    act(() => {
      root.render(<AnnualNewYearBanner year={2025} />);
    });
    expect(container.querySelector("a")?.getAttribute("href")).toBe(
      "/annual/2025",
    );
  });
});
