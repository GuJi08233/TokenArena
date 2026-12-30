import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { hasLocale } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { redirect } from "@/i18n/navigation";
import { routing } from "@/i18n/routing";
import { getDefaultAnnualSummaryYear } from "@/lib/annual";
import { resolveAppLocale } from "@/lib/site-url";
import { parseRouteUsername } from "@/lib/social/route-guards";

type PublicAnnualIndexPageProps = {
  params: Promise<{ locale: string; username: string }>;
};

export async function generateMetadata({
  params,
}: PublicAnnualIndexPageProps): Promise<Metadata> {
  const { locale, username } = await params;
  const canonicalUsername = parseRouteUsername(username);

  if (!canonicalUsername) {
    return {
      title: "Token Arena",
    };
  }

  const resolvedLocale = resolveAppLocale(locale);
  const defaultYear = getDefaultAnnualSummaryYear();
  const t = await getTranslations({
    locale: resolvedLocale,
    namespace: "annual",
  });

  return {
    title: t("meta.publicTitle", {
      username: canonicalUsername,
      year: defaultYear,
    }),
    description: t("meta.publicDescriptionEmpty", {
      username: canonicalUsername,
      year: defaultYear,
    }),
  };
}

export default async function PublicAnnualIndexPage({
  params,
}: PublicAnnualIndexPageProps) {
  const { locale, username } = await params;

  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  setRequestLocale(locale);

  const canonicalUsername = parseRouteUsername(username);
  if (!canonicalUsername) {
    notFound();
  }

  const defaultYear = getDefaultAnnualSummaryYear();

  redirect({
    href: `/u/${encodeURIComponent(canonicalUsername)}/annual/${defaultYear}`,
    locale,
  });
}
