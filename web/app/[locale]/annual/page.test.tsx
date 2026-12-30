import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error("notFound");
  }),
  redirect: vi.fn((input: { href: string; locale: string }) => {
    throw new Error(`redirect:${input.locale}:${input.href}`);
  }),
  setRequestLocale: vi.fn(),
  getOptionalSession: vi.fn(),
  redirectIfUsernameSetupNeeded: vi.fn(),
  getDefaultAnnualSummaryYear: vi.fn(() => 2026),
  container: ({
    children,
    href,
  }: {
    children?: React.ReactNode;
    href?: string;
  }) =>
    React.createElement(href ? "a" : "div", href ? { href } : null, children),
}));

function translator(namespace?: string) {
  return (key: string, values?: Record<string, unknown>) => {
    const path = namespace ? `${namespace}.${key}` : key;
    if (!values) {
      return path;
    }
    const pairs = Object.entries(values)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(",");
    return `${path}(${pairs})`;
  };
}

vi.mock("next/navigation", () => ({
  notFound: mocks.notFound,
}));
vi.mock("next-intl", () => ({
  hasLocale: (locales: readonly string[], locale: string) =>
    locales.includes(locale),
}));
vi.mock("next-intl/server", () => ({
  getTranslations: vi.fn(async (input: { namespace?: string }) =>
    translator(input?.namespace),
  ),
  setRequestLocale: mocks.setRequestLocale,
}));
vi.mock("@/i18n/navigation", () => ({
  Link: mocks.container,
  redirect: mocks.redirect,
}));
vi.mock("@/components/app/app-shell", () => ({
  AppShell: mocks.container,
}));
vi.mock("@/components/ui/badge", () => ({
  Badge: mocks.container,
}));
vi.mock("@/components/ui/button", () => ({
  Button: mocks.container,
}));
vi.mock("@/components/ui/card", () => ({
  Card: mocks.container,
  CardContent: mocks.container,
  CardHeader: mocks.container,
  CardTitle: mocks.container,
}));
vi.mock("@/lib/account-setup", () => ({
  redirectIfUsernameSetupNeeded: mocks.redirectIfUsernameSetupNeeded,
}));
vi.mock("@/lib/annual", () => ({
  getDefaultAnnualSummaryYear: mocks.getDefaultAnnualSummaryYear,
}));
vi.mock("@/lib/session", () => ({
  getOptionalSession: mocks.getOptionalSession,
}));
vi.mock("@/lib/site-url", () => ({
  buildAbsoluteUrl: (path: string) => `https://token.example.com${path}`,
  resolveAppLocale: (value: string) => (value === "zh" ? "zh" : "en"),
}));

import AnnualIndexPage, { generateMetadata } from "./page";

describe("AnnualIndexPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getOptionalSession.mockResolvedValue(null);
    mocks.getDefaultAnnualSummaryYear.mockReturnValue(2026);
  });

  it("calls notFound for an unsupported locale", async () => {
    await expect(
      AnnualIndexPage({ params: Promise.resolve({ locale: "fr" }) }),
    ).rejects.toThrow("notFound");
    expect(mocks.setRequestLocale).not.toHaveBeenCalled();
  });

  it("redirects authenticated users to the default annual summary year", async () => {
    const user = { id: "user-1", email: "dev@example.com", username: "dev" };
    mocks.getOptionalSession.mockResolvedValue({ user });

    await expect(
      AnnualIndexPage({ params: Promise.resolve({ locale: "en" }) }),
    ).rejects.toThrow("redirect:en:/annual/2026");

    expect(mocks.setRequestLocale).toHaveBeenCalledWith("en");
    expect(mocks.redirectIfUsernameSetupNeeded).toHaveBeenCalledWith(
      "en",
      user,
    );
    expect(mocks.redirect).toHaveBeenCalledWith({
      href: "/annual/2026",
      locale: "en",
    });
  });

  it("honors username setup redirects before entering the annual studio", async () => {
    const user = {
      id: "user-2",
      email: "new@example.com",
      usernameNeedsSetup: true,
    };
    mocks.getOptionalSession.mockResolvedValue({ user });
    mocks.redirectIfUsernameSetupNeeded.mockImplementation(() => {
      throw new Error("redirect:/zh/settings/account");
    });

    await expect(
      AnnualIndexPage({ params: Promise.resolve({ locale: "zh" }) }),
    ).rejects.toThrow("redirect:/zh/settings/account");
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it("renders the celebratory guest teaser with login and leaderboard links", async () => {
    const markup = renderToStaticMarkup(
      await AnnualIndexPage({ params: Promise.resolve({ locale: "zh" }) }),
    );

    expect(mocks.setRequestLocale).toHaveBeenCalledWith("zh");
    expect(markup).toContain("annual.guest.badge(year=2026)");
    expect(markup).toContain("annual.guest.title(year=2026)");
    expect(markup).toContain("annual.guest.features.story.title");
    expect(markup).toContain("annual.guest.features.cards.title");
    expect(markup).toContain("annual.guest.features.archetype.title");
    expect(markup).toContain('href="/login"');
    expect(markup).toContain('href="/leaderboard"');
  });

  it("exports localized New Year metadata with OG and Twitter cards", async () => {
    const metadata = await generateMetadata({
      params: Promise.resolve({ locale: "en" }),
    });

    expect(metadata).toMatchObject({
      title: "annual.meta.landingTitle(year=2026)",
      description: "annual.meta.landingDescription(year=2026)",
      alternates: {
        canonical: "https://token.example.com/en/annual",
      },
      openGraph: {
        url: "https://token.example.com/en/annual",
        images: [
          expect.objectContaining({
            url: "https://token.example.com/share-cover.png",
          }),
        ],
      },
      twitter: {
        card: "summary_large_image",
        images: ["https://token.example.com/share-cover.png"],
      },
    });
  });
});
