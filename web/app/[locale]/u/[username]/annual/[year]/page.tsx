import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { hasLocale } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { AnnualSummaryExperience } from "@/components/annual/annual-summary-experience";
import { AppShell } from "@/components/app/app-shell";
import { routing } from "@/i18n/routing";
import { isUserIdAdmin } from "@/lib/admin-auth";
import { parseAnnualCardTheme, parseAnnualSummaryYear } from "@/lib/annual";
import { getPublicAnnualSummaryByUsername } from "@/lib/annual/queries";
import { getOptionalSession } from "@/lib/session";
import {
  buildAbsoluteUrl,
  getAppOrigin,
  resolveAppLocale,
} from "@/lib/site-url";
import { parseRouteUsername } from "@/lib/social/route-guards";
import { formatTokenCount } from "@/lib/usage/format";

type PublicAnnualSummaryPageProps = {
  params: Promise<{
    locale: string;
    username: string;
    year: string;
  }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

function firstSearchParam(
  value: string | string[] | undefined,
): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export async function generateMetadata({
  params,
  searchParams,
}: PublicAnnualSummaryPageProps): Promise<Metadata> {
  const [{ locale, username, year }, resolvedSearchParams] = await Promise.all([
    params,
    searchParams
      ? searchParams.then((value) => value ?? {})
      : Promise.resolve<Record<string, string | string[] | undefined>>({}),
  ]);

  const resolvedLocale = resolveAppLocale(locale);
  const canonicalUsername = parseRouteUsername(username);
  const parsedYear = parseAnnualSummaryYear(year);

  if (!canonicalUsername || parsedYear === null) {
    return {
      title: "Token Arena",
    };
  }

  const [t, summary] = await Promise.all([
    getTranslations({ locale: resolvedLocale, namespace: "annual" }),
    getPublicAnnualSummaryByUsername({
      username: canonicalUsername,
      year: parsedYear,
    }),
  ]);

  const theme = parseAnnualCardTheme(
    firstSearchParam(resolvedSearchParams.theme),
  );
  const displayUsername = summary?.user.username ?? canonicalUsername;
  const title = t("meta.publicTitle", {
    username: displayUsername,
    year: parsedYear,
  });
  const description = summary?.hasData
    ? t("meta.publicDescription", {
        username: displayUsername,
        year: parsedYear,
        tokens: formatTokenCount(summary.totals.totalTokens, resolvedLocale),
        days: summary.totals.activeDays,
        persona: t(`personas.${summary.persona}.title`),
      })
    : t("meta.publicDescriptionEmpty", {
        username: displayUsername,
        year: parsedYear,
      });

  if (!summary) {
    return {
      title,
      description,
      robots: {
        index: false,
        follow: false,
      },
    };
  }

  const canonicalPath = `/${resolvedLocale}/u/${encodeURIComponent(displayUsername)}/annual/${parsedYear}`;
  const pageUrl = buildAbsoluteUrl(canonicalPath);
  const shareCoverUrl = buildAbsoluteUrl("/share-cover.png");
  const cardSvgUrl = buildAbsoluteUrl(
    `${canonicalPath}/card.svg?theme=${encodeURIComponent(theme)}`,
  );
  const imageAlt = t("meta.ogImageAlt", {
    username: displayUsername,
    year: parsedYear,
  });

  return {
    title,
    description,
    alternates: pageUrl ? { canonical: pageUrl } : undefined,
    openGraph: {
      title,
      description,
      url: pageUrl ?? undefined,
      siteName: "Token Arena",
      locale: resolvedLocale,
      type: "website",
      images: shareCoverUrl
        ? [
            {
              url: shareCoverUrl,
              alt: imageAlt,
            },
          ]
        : undefined,
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: shareCoverUrl ? [shareCoverUrl] : undefined,
    },
    other: cardSvgUrl
      ? {
          "tokenarena:card-svg": cardSvgUrl,
        }
      : undefined,
  };
}

export default async function PublicAnnualSummaryPage({
  params,
  searchParams,
}: PublicAnnualSummaryPageProps) {
  const [{ locale, username, year }, resolvedSearchParams, session] =
    await Promise.all([
      params,
      searchParams
        ? searchParams.then((value) => value ?? {})
        : Promise.resolve<Record<string, string | string[] | undefined>>({}),
      getOptionalSession(),
    ]);

  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  setRequestLocale(locale);

  const canonicalUsername = parseRouteUsername(username);
  const parsedYear = parseAnnualSummaryYear(year);

  if (!canonicalUsername || parsedYear === null) {
    notFound();
  }

  const viewerIsAdmin = session
    ? await isUserIdAdmin({
        id: session.user.id,
        email: session.user.email,
        username: session.user.username,
      })
    : false;

  const summary = await getPublicAnnualSummaryByUsername({
    username: canonicalUsername,
    year: parsedYear,
    viewerUserId: session?.user.id ?? null,
    viewerIsAdmin,
  });

  if (!summary) {
    notFound();
  }

  const appOrigin = getAppOrigin() ?? "";
  const initialTheme = parseAnnualCardTheme(
    firstSearchParam(resolvedSearchParams.theme),
  );

  return (
    <AppShell
      locale={locale}
      viewer={
        session
          ? {
              id: session.user.id,
              email: session.user.email,
              name: session.user.name,
              image: session.user.image,
              username: session.user.username,
              usernameAutoAdjusted: session.user.usernameAutoAdjusted,
            }
          : null
      }
      appOrigin={appOrigin || undefined}
    >
      <AnnualSummaryExperience
        summary={summary}
        isOwner={session?.user.id === summary.user.id}
        locale={locale}
        appOrigin={appOrigin}
        initialTheme={initialTheme}
      />
    </AppShell>
  );
}
