import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";

import { AdminUserSwitcher } from "@/components/admin/admin-user-switcher";
import { AnnualNewYearBanner } from "@/components/annual/annual-new-year-banner";
import { AppShell } from "@/components/app/app-shell";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { BreakdownGrid } from "@/components/usage/breakdown-grid";
import { CliSetupSteps } from "@/components/usage/cli-setup-steps";
import { EmptyState } from "@/components/usage/empty-state";
import { hasActiveFilters } from "@/components/usage/filter-state";
import { FiltersBar } from "@/components/usage/filters-bar";
import { KpiGrid } from "@/components/usage/kpi-grid";
import { UsagePageShell } from "@/components/usage/page-shell";
import { SessionsSection } from "@/components/usage/sessions-section";
import { ToolModelOverviewSection } from "@/components/usage/tool-model-overview-section";
import { UsageShareMenu } from "@/components/usage/usage-share-menu";
import { UsageVisualizationCard } from "@/components/usage/usage-visualization-card";
import { Link } from "@/i18n/navigation";
import { redirectIfUsernameSetupNeeded } from "@/lib/account-setup";
import { isUserIdAdmin } from "@/lib/admin-auth";
import { getDefaultAnnualSummaryYear } from "@/lib/annual";
import { getRequestOrigin } from "@/lib/request-origin";
import { getSessionOrRedirect } from "@/lib/session";
import { getAppOrigin } from "@/lib/site-url";
import { buildActivitySvgUrl } from "@/lib/social/heatmap-svg";
import { getActivityHeatmap365 } from "@/lib/social/queries";
import { getUsageDashboardData } from "@/lib/usage/dashboard.server";
import {
  buildClearUsageFiltersHref,
  parseUsageDashboardSearchParams,
} from "@/lib/usage/dashboard-page-query";
import { InvalidDateRangeError } from "@/lib/usage/date-range";
import { formatDateTime } from "@/lib/usage/format";
import { getFilterOptions } from "@/lib/usage/queries";
import {
  SETTINGS_CLI_KEYS_HREF,
  settingsCliKeysHrefWithCreateDialog,
} from "@/lib/usage/settings-routes";
import { buildUsageShareCardData } from "@/lib/usage/share-card";

type UsagePageProps = {
  params: Promise<{ locale: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "usage" });

  return {
    title: `${t("overviewTitle")} | Token Arena`,
  };
}

function resolveQueryParams(
  params: Record<string, string | string[] | undefined>,
  locale: string,
) {
  const parsed = parseUsageDashboardSearchParams(params);

  if (!parsed.success) {
    redirect(`/${locale}/usage`);
  }

  return parsed.data;
}

export default async function UsagePage({
  params,
  searchParams,
}: UsagePageProps) {
  const [{ locale }, resolvedSearchParams] = await Promise.all([
    params,
    searchParams ? searchParams.then((v) => v ?? {}) : Promise.resolve({}),
  ]);
  const session = await getSessionOrRedirect(locale);
  redirectIfUsernameSetupNeeded(locale, session.user);
  const query = resolveQueryParams(resolvedSearchParams, locale);
  const [t, tProfile, isAdmin, dashboardResult] = await Promise.all([
    getTranslations({ locale, namespace: "usage" }),
    getTranslations({
      locale,
      namespace: "social.profile",
    }),
    isUserIdAdmin({
      id: session.user.id,
      email: session.user.email,
      username: session.user.username,
    }),
    getUsageDashboardData({
      userId: session.user.id,
      query,
    }).catch((error: unknown) => {
      if (error instanceof InvalidDateRangeError) {
        return null;
      }
      throw error;
    }),
  ]);
  if (!dashboardResult) {
    redirect(`/${locale}/usage`);
  }
  const { dashboard, preference } = dashboardResult;
  // Run the secondary queries after the dashboard snapshot has been reduced.
  // Keeping these phases separate avoids retaining several large Prisma result
  // sets in memory at the same time.
  const [filterOptions, activityHeatmap] = await Promise.all([
    getFilterOptions(session.user.id, {
      range: dashboard.range,
      selectedFilters: dashboard.filters,
    }),
    getActivityHeatmap365({
      userId: session.user.id,
      timezone: preference.timezone,
    }),
  ]);

  const hasData =
    dashboard.overview.totalTokens.current > 0 ||
    dashboard.overview.sessions.current > 0;
  const hasFilters = hasActiveFilters(dashboard.filters);
  const usageReportShareData =
    hasData && !dashboard.truncated
      ? buildUsageShareCardData({
          username: session.user.username ?? "Anonymous Builder",
          range: dashboard.range,
          filters: dashboard.filters,
          overview: dashboard.overview,
          pricingSummary: dashboard.pricingSummary,
          breakdowns: dashboard.breakdowns,
          tokenTrend: dashboard.tokenTrend,
        })
      : null;
  const lastSyncedText = dashboard.lastSyncedAt
    ? t("lastSynced", {
        value: formatDateTime(
          dashboard.lastSyncedAt,
          preference.timezone,
          locale,
        ),
      })
    : t("noSyncYet");
  const hasKeys =
    filterOptions.hasAnyApiKey ?? filterOptions.apiKeys.length > 0;
  const cliKeysHref = hasKeys
    ? SETTINGS_CLI_KEYS_HREF
    : settingsCliKeysHrefWithCreateDialog();
  const appUrl =
    getAppOrigin() ??
    (await getRequestOrigin().catch(() => undefined)) ??
    "https://token.yishiguji.com";
  const compactSvgUrl =
    preference.publicProfileEnabled && session.user.username
      ? buildActivitySvgUrl({
          baseUrl: appUrl,
          locale,
          username: session.user.username,
        })
      : null;
  const heatmapMarkdown = compactSvgUrl
    ? `![TokenArena Activity](${compactSvgUrl})`
    : null;
  const clearFiltersHref = buildClearUsageFiltersHref(query);
  const cliActionButton = (
    <Button asChild size="default">
      <Link href={cliKeysHref}>
        {hasKeys ? t("cliSetup.manageKeys") : t("emptyState.createFirstKey")}
      </Link>
    </Button>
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
      usageReportShareData={usageReportShareData}
      appOrigin={appUrl}
    >
      <UsagePageShell>
        <div className="space-y-4">
          <AnnualNewYearBanner year={getDefaultAnnualSummaryYear()} />

          <Suspense fallback={null}>
            <FiltersBar
              preset={dashboard.range.preset}
              range={{
                from: dashboard.range.from.toISOString(),
                to: dashboard.range.to.toISOString(),
                timezone: dashboard.range.timezone,
              }}
              filters={dashboard.filters}
              options={filterOptions}
              lastSyncedAt={dashboard.lastSyncedAt?.toISOString() ?? null}
              lastSyncedText={lastSyncedText}
              cliSetupSlot={<CliSetupSteps step1Action={cliActionButton} />}
              shareSlot={
                <UsageShareMenu
                  username={session.user.username ?? ""}
                  publicProfileEnabled={preference.publicProfileEnabled}
                  appUrl={appUrl}
                  usageReportShareData={usageReportShareData}
                  heatmapMarkdown={heatmapMarkdown}
                />
              }
              adminSlot={
                isAdmin ? <AdminUserSwitcher mode="inspect" /> : undefined
              }
            />
          </Suspense>

          {dashboard.truncated ? (
            <Alert variant="destructive">
              <AlertDescription>{t("partialDataWarning")}</AlertDescription>
            </Alert>
          ) : null}

          {hasData || dashboard.truncated ? (
            <>
              <KpiGrid
                overview={dashboard.overview}
                pricingSummary={dashboard.pricingSummary}
                modelPricingRows={dashboard.modelPricingRows}
                locale={locale}
              />
              <UsageVisualizationCard
                trendData={dashboard.tokenTrend}
                toolTrend={dashboard.toolTrend}
                modelTrend={dashboard.modelTrend}
                heatmapData={dashboard.hourlyActivityHeatmap}
                yearlyHeatmap={{
                  locale,
                  days: activityHeatmap,
                  lessLabel: tProfile("less"),
                  moreLabel: tProfile("more"),
                  markdown: heatmapMarkdown,
                }}
              />
              <ToolModelOverviewSection
                tools={dashboard.breakdowns.tools}
                models={dashboard.breakdowns.models}
                modelPricingRows={dashboard.modelPricingRows}
                activeFilters={dashboard.filters}
              />
              <BreakdownGrid
                breakdowns={dashboard.breakdowns}
                activeFilters={dashboard.filters}
                dimensions={["devices", "projects"]}
              />
              <SessionsSection
                sessions={dashboard.sessions}
                totalCount={
                  dashboard.sessionListTotalCount ??
                  dashboard.overview.sessions.current
                }
                timezone={preference.timezone}
              />
            </>
          ) : hasFilters ? (
            <Card>
              <CardHeader>
                <CardTitle>{t("filteredEmptyTitle")}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col items-start gap-3">
                <p className="text-sm text-muted-foreground">
                  {t("filteredEmptyDescription")}
                </p>
                <Button asChild size="sm" variant="outline">
                  <Link href={clearFiltersHref}>{t("filters.clearAll")}</Link>
                </Button>
              </CardContent>
            </Card>
          ) : (
            <EmptyState step1Action={cliActionButton} />
          )}
        </div>
      </UsagePageShell>
    </AppShell>
  );
}
