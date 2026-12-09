import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `proxy.ts` is the only thing standing between an unauthenticated request and
 * every protected route, and it lives outside the `app/`, `components/`,
 * `hooks/` and `lib/` trees. It had no test, so a wrong condition here would
 * have shipped silently.
 *
 * next-intl's middleware is replaced with a marked response: these cases are about the
 * auth decisions, and the real middleware cannot be imported under Node (it
 * pulls the extensionless `next/server`).
 */
const i18nRouting = vi.hoisted(() =>
  vi.fn(() => new Response(null, { headers: { "x-test-route": "i18n" } })),
);

function isI18nFallthrough(response: Response) {
  return response.headers.get("x-test-route") === "i18n";
}
vi.mock("next-intl/middleware", () => ({
  default: () => i18nRouting,
}));

import { config, proxy } from "./proxy";

function buildRequest(
  url: string,
  options: { cookie?: string; acceptLanguage?: string } = {},
) {
  const headers = new Headers();
  if (options.cookie) headers.set("cookie", options.cookie);
  if (options.acceptLanguage) {
    headers.set("accept-language", options.acceptLanguage);
  }
  return new NextRequest(new Request(url, { headers }));
}

const SESSION_COOKIE = "better-auth.session_token=abc123";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("proxy protected routes", () => {
  it.each([
    "/en/usage",
    "/zh/usage",
    "/en/settings",
    "/zh/settings/cli-keys",
    "/en/following",
    "/zh/followers",
    "/en/achievements",
    "/zh/achievements",
    "/en/achievements/detail",
    "/en/admin",
    "/zh/admin",
    "/en/admin/settings",
    "/en/admin/users/user-1/usage",
    "/zh/admin/users/user-1/usage",
  ])("redirects an unauthenticated request to %s", (path) => {
    const response = proxy(buildRequest(`http://localhost:3000${path}`));

    // A redirect, not the i18n fallthrough: this is the auth boundary.
    expect(i18nRouting).not.toHaveBeenCalled();
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.pathname).toBe("/en/login");
    expect(location.searchParams.get("invalid")).toBe("1");
  });

  it("sends an authenticated request on a protected path through i18n routing", () => {
    const response = proxy(
      buildRequest("http://localhost:3000/en/usage", {
        cookie: SESSION_COOKIE,
      }),
    );

    expect(isI18nFallthrough(response)).toBe(true);
    expect(i18nRouting).toHaveBeenCalledTimes(1);
  });

  it("treats an empty session cookie as unauthenticated", () => {
    const response = proxy(
      buildRequest("http://localhost:3000/en/usage", { cookie: "other=1" }),
    );

    expect(i18nRouting).not.toHaveBeenCalled();
    expect(response.status).toBe(307);
  });
});

describe("proxy auth pages", () => {
  it.each([
    "/en/login",
    "/zh/register",
  ])("redirects an authenticated request on %s to the dashboard", (path) => {
    const response = proxy(
      buildRequest(`http://localhost:3000${path}`, {
        cookie: SESSION_COOKIE,
      }),
    );

    expect(i18nRouting).not.toHaveBeenCalled();
    expect(response.status).toBe(307);
    expect(new URL(response.headers.get("location") ?? "").pathname).toBe(
      "/en/usage",
    );
  });

  it("does not bounce an authenticated request that was sent here by a failed session check", () => {
    // Without the invalid=1 exemption this pair of rules loops forever.
    const response = proxy(
      buildRequest("http://localhost:3000/en/login?invalid=1", {
        cookie: SESSION_COOKIE,
      }),
    );

    expect(isI18nFallthrough(response)).toBe(true);
    expect(i18nRouting).toHaveBeenCalledTimes(1);
  });

  it("lets an unauthenticated request reach the login page", () => {
    const response = proxy(buildRequest("http://localhost:3000/en/login"));

    expect(isI18nFallthrough(response)).toBe(true);
  });
});

describe("proxy public routes", () => {
  it.each([
    "/en/leaderboard",
    "/zh/people",
    "/en",
    "/zh/u/someone",
    "/en/u/foo.bar",
    "/u/alice.a1b2c3",
  ])("passes %s through to i18n routing", (path) => {
    const response = proxy(buildRequest(`http://localhost:3000${path}`));

    expect(isI18nFallthrough(response)).toBe(true);
    expect(i18nRouting).toHaveBeenCalledTimes(1);
  });

  it("does not treat a nested protected prefix as public", () => {
    const response = proxy(
      buildRequest("http://localhost:3000/en/usage/setup"),
    );

    expect(response.status).toBe(307);
  });

  it("uses path-segment boundaries so sibling prefixes are not falsely protected", () => {
    for (const path of ["/en/setting", "/en/usages", "/en/achievements-info"]) {
      const response = proxy(buildRequest(`http://localhost:3000${path}`));
      expect(isI18nFallthrough(response)).toBe(true);
    }
  });
});

describe("proxy matcher", () => {
  const matcherPattern = new RegExp(`^${config.matcher[0]}$`);

  it.each([
    "/en/u/foo.bar",
    "/u/alice.a1b2c3",
    "/en/usage/foo.bar",
    "/en/achievements",
    "/zh/leaderboard",
  ])("matches page path %s", (path) => {
    expect(matcherPattern.test(path)).toBe(true);
  });

  it.each([
    "/api",
    "/api/badges/alice",
    "/_next/static/chunk.js",
    "/_vercel/insights/script.js",
    "/favicon.ico",
    "/logo_green.svg",
    "/en/u/alice/activity.svg",
    "/robots.txt",
    "/manifest.webmanifest",
    "/fonts/inter.woff2",
  ])("skips API or static asset path %s", (path) => {
    expect(matcherPattern.test(path)).toBe(false);
  });
});

describe("proxy locale detection for redirects", () => {
  it("prefers the locale cookie", () => {
    const response = proxy(
      buildRequest("http://localhost:3000/en/usage", {
        cookie: "tb-locale=zh",
        acceptLanguage: "en-US,en;q=0.9",
      }),
    );

    expect(new URL(response.headers.get("location") ?? "").pathname).toBe(
      "/zh/login",
    );
  });

  it("falls back to accept-language", () => {
    const response = proxy(
      buildRequest("http://localhost:3000/en/usage", {
        acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.8",
      }),
    );

    expect(new URL(response.headers.get("location") ?? "").pathname).toBe(
      "/zh/login",
    );
  });

  it("falls back to the default locale", () => {
    const response = proxy(buildRequest("http://localhost:3000/en/usage"));

    expect(new URL(response.headers.get("location") ?? "").pathname).toBe(
      "/en/login",
    );
  });
});

describe("proxy security headers", () => {
  it.each([
    ["an i18n fallthrough", "http://localhost:3000/en/leaderboard", undefined],
    [
      "a dotted username profile",
      "http://localhost:3000/en/u/foo.bar",
      undefined,
    ],
    ["a login redirect", "http://localhost:3000/en/usage", undefined],
    [
      "an authenticated bounce",
      "http://localhost:3000/en/login",
      SESSION_COOKIE,
    ],
  ])("forbids framing on %s", (_case, url, cookie) => {
    const response = proxy(buildRequest(url, { cookie }));

    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toBe(
      "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe(
      "strict-origin-when-cross-origin",
    );
    expect(response.headers.get("permissions-policy")).toBe(
      "camera=(), microphone=(), geolocation=()",
    );
  });
});
