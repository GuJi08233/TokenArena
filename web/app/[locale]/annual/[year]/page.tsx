import { ArrowRight, Lock, Sparkles } from "lucide-react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { hasLocale } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { AnnualSummaryExperience } from "@/components/annual/annual-summary-experience";
import { AppShell } from "@/components/app/app-shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Link } from "@/i18n/navigation";
import { routing } from "@/i18n/routing";
import { redirectIfUsernameSetupNeeded } from "@/lib/account-setup";
import {
  getDefaultAnnualSummaryYear,
  parseAnnualCardTheme,
  parseAnnualSummaryYear,
} from "@/lib/annual";
import { getAnnualSummaryForUser } from "@/lib/annual/queries";
import { getOptionalSession } from "@/lib/session";
import { getAppOrigin, resolveAppLocale } from "@/lib/site-url";

type AnnualYearPageProps = {
  params: Promise<{ locale: string; year: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

function firstSearchParam(
  value: string | string[] | undefined,
): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export async function generateMetadata({
  params,
}: AnnualYearPageProps): Promise<Metadata> {
  const { locale, year } = await params;
  const resolvedLocale = resolveAppLocale(locale);
  const parsedYear = parseAnnualSummaryYear(year);
  const displayYear = parsedYear ?? getDefaultAnnualSummaryYear();
  const t = await getTranslations({
    locale: resolvedLocale,
    namespace: "annual",
  });

  return {
    title: t("meta.personalTitle", { year: displayYear }),
    description: t("meta.personalDescription", { year: displayYear }),
    robots: {
      index: false,
      follow: false,
    },
  };
}

export default async function AnnualYearPage({
  params,
  searchParams,
}: AnnualYearPageProps) {
  const [{ locale, year }, resolvedSearchParams, session] = await Promise.all([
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

  const parsedYear = parseAnnualSummaryYear(year);
  if (parsedYear === null) {
    notFound();
  }

  if (!session) {
    const t = await getTranslations({ locale, namespace: "annual" });
    return (
      <AppShell locale={locale} viewer={null}>
        <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center py-8">
          <Card className="relative overflow-hidden border-border/70 bg-card shadow-sm">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-1 bg-gradient-to-r from-rose-500 via-amber-400 to-rose-500"
            />
            <CardContent className="space-y-5 p-6 sm:p-8">
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  variant="outline"
                  className="gap-1.5 border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                >
                  <Sparkles className="size-3.5" aria-hidden="true" />
                  {t("guest.badge", { year: parsedYear })}
                </Badge>
              </div>

              <div className="space-y-2">
                <div className="flex items-center gap-2 text-muted-foreground">
                  <Lock className="size-4" aria-hidden="true" />
                  <h1 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
                    {t("guest.gateTitle", { year: parsedYear })}
                  </h1>
                </div>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  {t("guest.gateDescription", { year: parsedYear })}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3 pt-1">
                <Button asChild className="gap-2">
                  <Link href="/login">
                    {t("guest.ctaSignIn", { year: parsedYear })}
                    <ArrowRight className="size-4" aria-hidden="true" />
                  </Link>
                </Button>
                <Button asChild variant="outline">
                  <Link href="/leaderboard">{t("guest.ctaLeaderboard")}</Link>
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      </AppShell>
    );
  }

  redirectIfUsernameSetupNeeded(locale, session.user);

  const summary = await getAnnualSummaryForUser({
    userId: session.user.id,
    year: parsedYear,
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
      viewer={{
        id: session.user.id,
        email: session.user.email,
        name: session.user.name,
        image: session.user.image,
        username: session.user.username,
        usernameAutoAdjusted: session.user.usernameAutoAdjusted,
      }}
      appOrigin={appOrigin || undefined}
    >
      <AnnualSummaryExperience
        summary={summary}
        isOwner={true}
        locale={locale}
        appOrigin={appOrigin}
        initialTheme={initialTheme}
      />
    </AppShell>
  );
}
