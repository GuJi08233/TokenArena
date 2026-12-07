import { getSessionCookie } from "better-auth/cookies";
import { type NextRequest, NextResponse } from "next/server";
import createMiddleware from "next-intl/middleware";
import { routing } from "./i18n/routing";
import {
  getPreferredLocale,
  localeCookieName,
  stripLocalePrefix,
} from "./lib/i18n";

const PROTECTED_PREFIXES = [
  "/usage",
  "/settings",
  "/following",
  "/followers",
  "/achievements",
  "/admin",
];
const AUTH_PAGES = ["/login", "/register"];
const handleI18nRouting = createMiddleware(routing);

/**
 * Baseline protections for every page, which had none: any site could frame
 * them to stage clickjacking. The matcher below skips `/api` and static asset
 * extensions (including `.svg`), so the SVG routes keep their own policy while
 * dotted usernames such as `/en/u/foo.bar` still run through the proxy.
 */
const PAGE_SECURITY_HEADERS = {
  "content-security-policy":
    "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
} as const;

function withSecurityHeaders<T extends Response>(response: T) {
  for (const [name, value] of Object.entries(PAGE_SECURITY_HEADERS)) {
    response.headers.set(name, value);
  }

  return response;
}

function detectLocale(request: NextRequest) {
  return getPreferredLocale({
    cookieLocale: request.cookies.get(localeCookieName)?.value,
    acceptLanguage: request.headers.get("accept-language"),
  });
}

export function proxy(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const pathname = stripLocalePrefix(request.nextUrl.pathname);
  const hasSessionCookie = Boolean(getSessionCookie(request));
  const isProtectedPath = PROTECTED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
  const isAuthPage = AUTH_PAGES.includes(pathname);
  const isInvalidSessionBounce = searchParams.get("invalid") === "1";

  if (isProtectedPath && !hasSessionCookie) {
    const locale = detectLocale(request);
    const loginUrl = new URL(`/${locale}/login`, request.url);
    loginUrl.searchParams.set("invalid", "1");
    return withSecurityHeaders(NextResponse.redirect(loginUrl));
  }

  if (isAuthPage && hasSessionCookie && !isInvalidSessionBounce) {
    const locale = detectLocale(request);
    return withSecurityHeaders(
      NextResponse.redirect(new URL(`/${locale}/usage`, request.url)),
    );
  }

  return withSecurityHeaders(handleI18nRouting(request));
}

export const config = {
  matcher: [
    "/((?!api(?:/|$)|_next(?:/|$)|_vercel(?:/|$)|.*\\.(?:png|jpg|jpeg|gif|webp|svg|ico|css|js|map|txt|xml|json|woff|woff2|ttf|eot|pdf|webmanifest)$).*)",
  ],
};
