import {
  ArrowRight,
  Layers,
  ReceiptText,
  Sparkles,
  Trophy,
} from "lucide-react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { hasLocale } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { AppShell } from "@/components/app/app-shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Link, redirect } from "@/i18n/navigation";
import { routing } from "@/i18n/routing";
import { redirectIfUsernameSetupNeeded } from "@/lib/account-setup";
import { getDefaultAnnualSummaryYear } from "@/lib/annual";
import { getOptionalSession } from "@/lib/session";
import { buildAbsoluteUrl, resolveAppLocale } from "@/lib/site-url";

type AnnualIndexPageProps = {
  params: Promise<{ locale: string }>;
};

export async function generateMetadata({
  params,
}: AnnualIndexPageProps): Promise<Metadata> {
  const { locale } = await params;
  const resolvedLocale = resolveAppLocale(locale);
  const defaultYear = getDefaultAnnualSummaryYear();
  const t = await getTranslations({
    locale: resolvedLocale,
    namespace: "annual",
  });
  const title = t("meta.landingTitle", { year: defaultYear });
  const description = t("meta.landingDescription", { year: defaultYear });
  const pageUrl = buildAbsoluteUrl(`/${resolvedLocale}/annual`);
  const imageUrl = buildAbsoluteUrl("/share-cover.png");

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
      images: imageUrl ? [{ url: imageUrl, alt: title }] : undefined,
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: imageUrl ? [imageUrl] : undefined,
    },
  };
}

export default async function AnnualIndexPage({
  params,
}: AnnualIndexPageProps) {
  const [{ locale }, session] = await Promise.all([
    params,
    getOptionalSession(),
  ]);

  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  setRequestLocale(locale);

  const defaultYear = getDefaultAnnualSummaryYear();

  if (session) {
    redirectIfUsernameSetupNeeded(locale, session.user);
    redirect({ href: `/annual/${defaultYear}`, locale });
  }

  const t = await getTranslations({ locale, namespace: "annual" });
  const features = [
    {
      id: "story",
      icon: Layers,
      title: t("guest.features.story.title"),
      description: t("guest.features.story.description"),
    },
    {
      id: "cards",
      icon: ReceiptText,
      title: t("guest.features.cards.title"),
      description: t("guest.features.cards.description"),
    },
    {
      id: "archetype",
      icon: Trophy,
      title: t("guest.features.archetype.title"),
      description: t("guest.features.archetype.description"),
    },
  ] as const;

  return (
    <AppShell locale={locale} viewer={null}>
      <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col justify-center gap-6 py-4 sm:py-8">
        <section className="relative overflow-hidden border border-border/70 bg-gradient-to-br from-amber-500/[0.08] via-card to-rose-500/[0.08] p-6 shadow-sm sm:p-10 dark:from-amber-500/[0.12] dark:via-card dark:to-rose-500/[0.12]">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-1 bg-gradient-to-r from-rose-500 via-amber-400 to-rose-500"
          />
          <div className="flex flex-col gap-6">
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant="outline"
                className="gap-1.5 border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-xs font-medium tracking-wider text-amber-700 uppercase dark:text-amber-300"
              >
                <Sparkles className="size-3.5" aria-hidden="true" />
                {t("guest.badge", { year: defaultYear })}
              </Badge>
            </div>

            <div className="max-w-2xl space-y-3">
              <h1 className="text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
                {t("guest.title", { year: defaultYear })}
              </h1>
              <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">
                {t("guest.subtitle")}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <Button asChild size="lg" className="gap-2">
                <Link href="/login">
                  {t("guest.ctaSignIn", { year: defaultYear })}
                  <ArrowRight className="size-4" aria-hidden="true" />
                </Link>
              </Button>
              <Button asChild variant="outline" size="lg">
                <Link href="/leaderboard">{t("guest.ctaLeaderboard")}</Link>
              </Button>
            </div>
          </div>
        </section>

        <section className="space-y-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-xs font-semibold tracking-widest text-muted-foreground uppercase">
              {t("guest.previewLabel")}
            </h2>
            <p className="text-xs text-muted-foreground">
              {t("guest.previewCaption")}
            </p>
          </div>

          <div className="grid gap-4 md:grid-cols-3">
            {features.map((feature) => {
              const Icon = feature.icon;
              return (
                <Card
                  key={feature.id}
                  className="border-border/60 bg-card shadow-sm"
                >
                  <CardHeader className="space-y-2 pb-2">
                    <div className="inline-flex size-9 items-center justify-center border border-border/60 bg-muted/50 text-foreground">
                      <Icon className="size-4" aria-hidden="true" />
                    </div>
                    <CardTitle className="text-base">{feature.title}</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-sm leading-relaxed text-muted-foreground">
                      {feature.description}
                    </p>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </section>
      </div>
    </AppShell>
  );
}
