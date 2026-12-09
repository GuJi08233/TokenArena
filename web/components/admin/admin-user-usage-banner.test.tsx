import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { AdminUserUsageBanner } from "./admin-user-usage-banner";

vi.mock("next-intl", () => ({
  useTranslations:
    () => (key: string, values?: Record<string, string | number>) =>
      values ? `${key}:${Object.values(values).join(",")}` : key,
}));

vi.mock("next/image", () => ({
  default: ({ alt, src }: { alt: string; src: string }) =>
    React.createElement("img", { alt, src }),
}));

vi.mock("@/i18n/navigation", () => ({
  Link: ({ children, href }: { children: React.ReactNode; href: string }) =>
    React.createElement("a", { href }, children),
}));

vi.mock("@/components/admin/admin-user-switcher", () => ({
  AdminUserSwitcher: ({ activeUserId }: { activeUserId?: string }) =>
    React.createElement("div", {
      "data-slot": "admin-user-switcher",
      "data-active-user-id": activeUserId,
    }),
}));

describe("AdminUserUsageBanner", () => {
  it("renders target user details, status badges, switcher, and navigation links", () => {
    const markup = renderToStaticMarkup(
      <AdminUserUsageBanner
        targetUser={{
          id: "user-42",
          name: "Private Bob",
          username: "private_bob",
          email: "bob@example.com",
          image: null,
          isEffectiveAdmin: false,
          publicProfileEnabled: false,
          isWholeAccountExcluded: true,
          activeExclusionsCount: 1,
          timezone: "Asia/Shanghai",
          projectMode: "hashed",
        }}
        isViewingSelf={false}
      />,
    );

    expect(markup).toContain("adminViewBadge");
    expect(markup).toContain("Private Bob");
    expect(markup).toContain("@private_bob");
    expect(markup).toContain("bob@example.com");
    expect(markup).toContain("privateProfileBadge");
    expect(markup).toContain("excludedBadge");
    expect(markup).toContain("timezoneLabel:Asia/Shanghai");
    expect(markup).toContain("projectModeLabel:projectModes.hashed");
    expect(markup).toContain('data-active-user-id="user-42"');
    expect(markup).toContain('href="/u/private_bob"');
    expect(markup).toContain('href="/usage"');
    expect(markup).toContain('href="/admin?tab=users"');
  });

  it("renders self, admin, and partial exclusion badges when applicable", () => {
    const markup = renderToStaticMarkup(
      <AdminUserUsageBanner
        targetUser={{
          id: "admin-1",
          name: "Root Admin",
          username: "root_admin",
          email: "root@example.com",
          image: "https://example.com/avatar.png",
          isEffectiveAdmin: true,
          publicProfileEnabled: true,
          isWholeAccountExcluded: false,
          activeExclusionsCount: 2,
          timezone: "UTC",
          projectMode: "raw",
        }}
        isViewingSelf
      />,
    );

    expect(markup).toContain("viewingSelfBadge");
    expect(markup).toContain("roleAdmin");
    expect(markup).toContain("partialExclusionsBadge:2");
    expect(markup).not.toContain("privateProfileBadge");
    expect(markup).toContain('src="https://example.com/avatar.png"');
  });
});
