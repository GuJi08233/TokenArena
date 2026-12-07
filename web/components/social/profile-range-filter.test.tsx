// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProfileRangeFilter } from "./profile-range-filter";

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
}));

vi.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string) =>
    `${namespace}.${key}`,
}));

vi.mock("@/i18n/navigation", () => ({
  Link: ({
    children,
    href,
    ...rest
  }: {
    children: ReactNode;
    href: string;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
  useRouter: () => ({ replace: mocks.replace }),
}));

const basePath = "/u/alice";

describe("ProfileRangeFilter", () => {
  beforeEach(() => {
    mocks.replace.mockReset();
  });

  afterEach(() => {
    delete (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT;
  });

  it("links every preset back to the profile path", () => {
    const markup = renderToStaticMarkup(
      <ProfileRangeFilter
        basePath={basePath}
        preset="all"
        from={null}
        to={null}
        timezone="Asia/Shanghai"
      />,
    );

    // All-time is the default, so it drops the query string entirely.
    expect(markup).toContain('href="/u/alice"');
    expect(markup).toContain('href="/u/alice?preset=1d"');
    expect(markup).toContain('href="/u/alice?preset=7d"');
    expect(markup).toContain('href="/u/alice?preset=30d"');
    expect(markup).toContain("social.profile.rangeAll");
  });

  it("marks the active preset as the current page", () => {
    const markup = renderToStaticMarkup(
      <ProfileRangeFilter
        basePath={basePath}
        preset="7d"
        from="2026-03-17T16:00:00.000Z"
        to="2026-03-24T06:30:00.000Z"
        timezone="Asia/Shanghai"
      />,
    );

    expect(markup).toMatch(
      /href="\/u\/alice\?preset=7d"[^>]*aria-current="page"/,
    );
    expect(markup).not.toMatch(/href="\/u\/alice"[^>]*aria-current="page"/);
  });

  it("shows the resolved bounds in the viewed profile's timezone", () => {
    const markup = renderToStaticMarkup(
      <ProfileRangeFilter
        basePath={basePath}
        preset="custom"
        from="2026-02-28T16:00:00.000Z"
        to="2026-03-02T15:59:59.999Z"
        timezone="Asia/Shanghai"
      />,
    );

    expect(markup).toContain("2026-03-01");
    expect(markup).toContain("2026-03-02");
  });

  it("omits the caption when no range is applied", () => {
    const markup = renderToStaticMarkup(
      <ProfileRangeFilter
        basePath={basePath}
        preset="all"
        from={null}
        to={null}
        timezone="Asia/Shanghai"
      />,
    );

    expect(markup).not.toContain("→");
  });

  it("escapes usernames that need encoding in the preset links", () => {
    const markup = renderToStaticMarkup(
      <ProfileRangeFilter
        basePath="/u/a%20b"
        preset="all"
        from={null}
        to={null}
        timezone="UTC"
      />,
    );

    expect(markup).toContain('href="/u/a%20b?preset=30d"');
  });

  it("rejects inverted custom date ranges where from is after to", () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <ProfileRangeFilter
            basePath={basePath}
            preset="custom"
            from="2026-03-10T00:00:00.000Z"
            to="2026-03-05T00:00:00.000Z"
            timezone="UTC"
          />,
        );
      });

      const customButton = Array.from(
        container.querySelectorAll("button"),
      ).find((button) => button.textContent?.includes("usage.filters.custom"));
      expect(customButton).toBeTruthy();

      act(() => {
        customButton?.click();
      });

      const applyButton = Array.from(document.querySelectorAll("button")).find(
        (button) => button.textContent === "usage.filters.apply",
      );
      expect(applyButton).toBeTruthy();

      act(() => {
        applyButton?.click();
      });

      expect(mocks.replace).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain(
        "usage.filters.invalidDateRange",
      );
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });
});
