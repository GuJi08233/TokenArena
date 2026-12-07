import "server-only";

import type { z } from "zod";
import { SlidingWindowRateLimiter } from "@/lib/rate-limit";
import type { dashboardQuerySchema } from "@/lib/usage/contracts";
import { resolveDashboardRange } from "@/lib/usage/date-range";
import { getUsagePreference } from "@/lib/usage/preferences";
import {
  getLastSyncedAt,
  getUsageDashboardSnapshot,
} from "@/lib/usage/queries";
import type {
  ActivityTrendPoint,
  DashboardRange,
  DimensionTrendData,
  HourlyActivityHeatmapCell,
  ModelPricingRow,
  TokenTrendPoint,
  UsageBreakdowns,
  UsageFilters,
  UsageOverviewMetrics,
  UsagePricingSummary,
  UsageSessionRow,
} from "@/lib/usage/types";

export const USAGE_DASHBOARD_RATE_LIMIT = {
  limit: 60,
  windowMs: 60_000,
} as const;

export const USAGE_FILTERS_RATE_LIMIT = {
  limit: 60,
  windowMs: 60_000,
} as const;

export const usageDashboardRateLimiter = new SlidingWindowRateLimiter(
  USAGE_DASHBOARD_RATE_LIMIT,
);

export const usageFiltersRateLimiter = new SlidingWindowRateLimiter(
  USAGE_FILTERS_RATE_LIMIT,
);

/** Reset dashboard/filter read rate limiters (intended for isolated unit tests). */
export function resetUsageReadRateLimiters() {
  usageDashboardRateLimiter.reset();
  usageFiltersRateLimiter.reset();
}

export type UsageDashboardQuery = z.infer<typeof dashboardQuerySchema>;

export type UsageDashboardData = {
  range: DashboardRange;
  filters: UsageFilters;
  truncated: boolean;
  overview: UsageOverviewMetrics;
  tokenTrend: TokenTrendPoint[];
  toolTrend?: DimensionTrendData;
  modelTrend?: DimensionTrendData;
  activityTrend: ActivityTrendPoint[];
  hourlyActivityHeatmap: HourlyActivityHeatmapCell[];
  breakdowns: UsageBreakdowns;
  pricingSummary: UsagePricingSummary;
  modelPricingRows: ModelPricingRow[];
  sessions: UsageSessionRow[];
  sessionListTotalCount?: number;
  lastSyncedAt: Date | null;
};

export async function getUsageDashboardData(input: {
  userId: string;
  query: UsageDashboardQuery;
}) {
  const preference = await getUsagePreference(input.userId);
  const range = resolveDashboardRange({
    preset: input.query.preset,
    from: input.query.from,
    to: input.query.to,
    timezone: preference.timezone,
  });
  const filters: UsageFilters = {
    apiKeyId: input.query.apiKeyId,
    deviceId: input.query.deviceId,
    source: input.query.source,
    model: input.query.model,
    projectKey: input.query.projectKey,
  };

  const [
    {
      truncated,
      overview,
      tokenTrend,
      toolTrend,
      modelTrend,
      activityTrend,
      hourlyActivityHeatmap,
      breakdowns,
      pricingSummary,
      modelPricingRows,
      sessions,
      sessionListTotalCount,
    },
    lastSyncedAt,
  ] = await Promise.all([
    getUsageDashboardSnapshot({ userId: input.userId, range, filters }),
    getLastSyncedAt(input.userId),
  ]);

  const dashboard: UsageDashboardData = {
    range,
    filters,
    truncated,
    overview,
    tokenTrend,
    toolTrend,
    modelTrend,
    activityTrend,
    hourlyActivityHeatmap,
    breakdowns,
    pricingSummary,
    modelPricingRows,
    sessions,
    sessionListTotalCount,
    lastSyncedAt,
  };

  return { dashboard, preference };
}
