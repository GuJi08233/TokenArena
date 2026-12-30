import { notFound } from "next/navigation";
import { hasLocale } from "next-intl";
import { routing } from "@/i18n/routing";
import {
  parseAnnualCardTheme,
  parseAnnualSummaryYear,
} from "@/lib/annual/date";
import {
  annualCardSvgCache,
  annualCardSvgIpRateLimiter,
  annualCardSvgUsernameRateLimiter,
  getPublicAnnualSummaryByUsername,
} from "@/lib/annual/queries";
import { renderAnnualSummarySvg } from "@/lib/annual/svg-card";
import { createRateLimitResponse } from "@/lib/rate-limit";
import {
  extractClientIpKey,
  parseRouteUsername,
} from "@/lib/social/route-guards";
import { SVG_SECURITY_HEADERS } from "@/lib/social/svg-headers";

function parseHideCostParam(raw: string | null): boolean {
  return raw === "1" || raw === "true";
}

export async function GET(
  request: Request,
  context: {
    params: Promise<{ locale: string; username: string; year: string }>;
  },
) {
  const { locale, username: rawUsername, year: rawYear } = await context.params;

  // Proxy skips paths ending in `.svg`, so validate locale explicitly before
  // touching caches or Postgres.
  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  const username = parseRouteUsername(rawUsername);
  if (!username) {
    notFound();
  }

  const year = parseAnnualSummaryYear(rawYear);
  if (year === null) {
    notFound();
  }

  const ipDecision = annualCardSvgIpRateLimiter.check(
    extractClientIpKey(request),
  );
  if (!ipDecision.allowed) {
    return createRateLimitResponse(ipDecision);
  }

  const usernameDecision = annualCardSvgUsernameRateLimiter.check(username);
  if (!usernameDecision.allowed) {
    return createRateLimitResponse(usernameDecision);
  }

  const { searchParams } = new URL(request.url);
  const theme = parseAnnualCardTheme(searchParams.get("theme"));
  const hideCost = parseHideCostParam(searchParams.get("hideCost"));

  // Cache key depends ONLY on canonical (username, year, locale, theme, hideCost),
  // ignoring arbitrary cache-busting query parameters such as ?cb=.
  const svg = await annualCardSvgCache.getOrLoad(
    `${username}:${year}:${locale}:${theme}:${hideCost ? "1" : "0"}`,
    async () => {
      const summary = await getPublicAnnualSummaryByUsername({
        username,
        year,
      });

      if (!summary) {
        return null;
      }

      return renderAnnualSummarySvg(summary, {
        locale,
        theme,
        hideCost,
      });
    },
  );

  // Mask missing and private profiles identically with 404.
  if (!svg) {
    notFound();
  }

  return new Response(svg, {
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      // Kept short and without stale-while-revalidate so a profile made private
      // stops serving within five minutes.
      "Cache-Control": "public, max-age=300, s-maxage=300",
      ...SVG_SECURITY_HEADERS,
    },
  });
}
