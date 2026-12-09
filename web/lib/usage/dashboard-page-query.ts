import { buildUsageHref } from "@/components/usage/filter-query";
import { dashboardQuerySchema } from "@/lib/usage/contracts";
import type { UsageDashboardQuery } from "@/lib/usage/dashboard.server";

function firstValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

export function parseUsageDashboardSearchParams(
  params: Record<string, string | string[] | undefined>,
) {
  return dashboardQuerySchema.safeParse({
    preset: firstValue(params.preset),
    from: firstValue(params.from),
    to: firstValue(params.to),
    apiKeyId: params.apiKeyId,
    deviceId: params.deviceId,
    source: params.source,
    model: params.model,
    projectKey: params.projectKey,
  });
}

export function buildClearUsageFiltersHref(
  query: UsageDashboardQuery,
  basePath = "/usage",
): string {
  const baseSearch = new URLSearchParams();
  if (query.preset && query.preset !== "7d") {
    baseSearch.set("preset", query.preset);
  }
  if (query.preset === "custom" && query.from && query.to) {
    baseSearch.set("from", query.from);
    baseSearch.set("to", query.to);
  }

  return buildUsageHref(baseSearch.toString(), {}, basePath);
}
