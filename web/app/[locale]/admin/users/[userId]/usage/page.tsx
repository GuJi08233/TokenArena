import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";

import { AdminUserUsageBanner } from "@/components/admin/admin-user-usage-banner";
import { AppShell } from "@/components/app/app-shell";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { BreakdownGrid } from "@/components/usage/breakdown-grid";
import { getAdminUserUsageBasePath } from "@/components/usage/filter-query";
import { hasActiveFilters } from "@/components/usage/filter-state";
import { FiltersBar } from "@/components/usage/filters-bar";
import { KpiGrid } from "@/components/usage/kpi-grid";
import { UsagePageShell } from "@/components/usage/page-shell";
import { SessionsSection } from "@/components/usage/sessions-section";
import { ToolModelOverviewSection } from "@/components/usage/tool-model-overview-section";
import { UsageVisualizationCard } from "@/components/usage/usage-visualization-card";
import { Link } from "@/i18n/navigation";
import { getAdminSession, isEnvAdmin, isUserIdAdmin } from "@/lib/admin-auth";
import { prisma } from "@/lib/prisma";
import { getOptionalSession } from "@/lib/session";
import { getActivityHeatmap365 } from "@/lib/social/queries";
import { getUsageDashboardData } from "@/lib/usage/dashboard.server";
import {
  buildClearUsageFiltersHref,
  parseUsageDashboardSearchParams,
} from "@/lib/usage/dashboard-page-query";
import { InvalidDateRangeError } from "@/lib/usage/date-range";
import { formatDateTime } from "@/lib/usage/format";
import { getFilterOptions } from "@/lib/usage/queries";

type AdminUserUsagePageProps = {
  params: Promise<{ locale: string; userId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({
  params,
}: AdminUserUsagePageProps): Promise<Metadata> {
  const [{ locale, userId }, adminSession] = await Promise.all([
    params,
    getAdminSession(),
  ]);
  const t = await getTranslations({ locale, namespace: "admin.userUsage" });

  if (!adminSession) {
    return {
      title: `${t("title")} | Token Arena`,
      robots: {
        index: false,
        follow: false,
      },
    };
  }

  const targetUser = await prisma.user.findUnique({
    where: { id: userId },
    select: { username: true },
  });

  return {
    title: targetUser
      ? `@${targetUser.username} · ${t("title")} | Token Arena`
      : `${t("title")} | Token Arena`,
    robots: {
      index: false,
      follow: false,
    },
  };
}

export default async function AdminUserUsagePage({
  params,
  searchParams,
}: AdminUserUsagePageProps) {
  const [{ locale, userId }, resolvedSearchParams, session] = await Promise.all(
    [
      params,
      searchParams
        ? searchParams.then((v) => v ?? {})
        : Promise.resolve<Record<string, string | string[] | undefined>>({}),
      getOptionalSession(),
    ],
  );

  if (!session) {
    redirect(`/${locale}/login`);
  }

  const isAdmin = await isUserIdAdmin({
    id: session.user.id,
    email: session.user.email,
    username: session.user.username,
  });
  if (!isAdmin) {
    notFound();
  }

  const targetUser = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      username: true,
      email: true,
      image: true,
      role: true,
      leaderboardExclusions: {
        where: { active: true },
        select: {
          id: true,
          source: true,
          windowStart: true,
          windowEnd: true,
        },
      },
    },
  });

  if (!targetUser) {
    notFound();
  }

  const basePath = getAdminUserUsageBasePath(targetUser.id);
  const parsedQuery = parseUsageDashboardSearchParams(resolvedSearchParams);
  if (!parsedQuery.success) {
    redirect(`/${locale}${basePath}`);
  }
  const query = parsedQuery.data;

  const [t, tAdminUsage, tProfile, dashboardResult] = await Promise.all([
    getTranslations({ locale, namespace: "usage" }),
    getTranslations({ locale, namespace: "admin.userUsage" }),
    getTranslations({ locale, namespace: "social.profile" }),
    getUsageDashboardData({
      userId: targetUser.id,
      query,
    }).catch((error: unknown) => {
      if (error instanceof InvalidDateRangeError) {
        return null;
      }
      throw error;
    }),
  ]);

  if (!dashboardResult) {
    redirect(`/${locale}${basePath}`);
  }

  const { dashboard, preference } = dashboardResult;
  // Run secondary queries after reducing the dashboard snapshot to avoid
  // holding multiple large Prisma result sets in memory simultaneously.
  const [filterOptions, activityHeatmap] = await Promise.all([
    getFilterOptions(targetUser.id, {
      range: dashboard.range,
      selectedFilters: dashboard.filters,
    }),
    getActivityHeatmap365({
      userId: targetUser.id,
      timezone: preference.timezone,
    }),
  ]);

  const hasData =
    dashboard.overview.totalTokens.current > 0 ||
    dashboard.overview.sessions.current > 0;
  const hasFilters = hasActiveFilters(dashboard.filters);
  const lastSyncedText = dashboard.lastSyncedAt
    ? t("lastSynced", {
        value: formatDateTime(
          dashboard.lastSyncedAt,
          preference.timezone,
          locale,
        ),
      })
    : t("noSyncYet");
  const clearFiltersHref = buildClearUsageFiltersHref(query, basePath);
  const isWholeAccountExcluded = targetUser.leaderboardExclusions.some(
    (exclusion) =>
      exclusion.source === null &&
      exclusion.windowStart === null &&
      exclusion.windowEnd === null,
  );
  const isEffectiveAdmin =
    targetUser.role === "admin" ||
    isEnvAdmin({ email: targetUser.email, username: targetUser.username });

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
    >
      <UsagePageShell>
        <div className="space-y-4">
          <AdminUserUsageBanner
            targetUser={{
              id: targetUser.id,
              name: targetUser.name,
              username: targetUser.username,
              email: targetUser.email,
              image: targetUser.image,
              isEffectiveAdmin,
              publicProfileEnabled: preference.publicProfileEnabled,
              isWholeAccountExcluded,
              activeExclusionsCount: targetUser.leaderboardExclusions.length,
              timezone: preference.timezone,
              projectMode: preference.projectMode,
            }}
            isViewingSelf={targetUser.id === session.user.id}
          />

          <Suspense fallback={null}>
            <FiltersBar
              basePath={basePath}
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
                  markdown: null,
                }}
              />
              <ToolModelOverviewSection
                basePath={basePath}
                tools={dashboard.breakdowns.tools}
                models={dashboard.breakdowns.models}
                modelPricingRows={dashboard.modelPricingRows}
                activeFilters={dashboard.filters}
              />
              <BreakdownGrid
                basePath={basePath}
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
            <Card>
              <CardHeader>
                <CardTitle>{tAdminUsage("emptyTitle")}</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {tAdminUsage("emptyDescription", {
                    username: targetUser.username,
                  })}
                </p>
              </CardContent>
            </Card>
          )}
        </div>
      </UsagePageShell>
    </AppShell>
  );
}
