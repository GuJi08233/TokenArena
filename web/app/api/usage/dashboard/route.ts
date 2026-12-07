import { NextResponse } from "next/server";

import { createRateLimitResponse } from "@/lib/rate-limit";
import { getOptionalSession } from "@/lib/session";
import { dashboardQuerySchema } from "@/lib/usage/contracts";
import {
  getUsageDashboardData,
  usageDashboardRateLimiter,
} from "@/lib/usage/dashboard.server";
import { InvalidDateRangeError } from "@/lib/usage/date-range";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

function allValues(searchParams: URLSearchParams, key: string) {
  const values = searchParams.getAll(key);
  return values.length > 0 ? values : undefined;
}

function parseDashboardParams(request: Request) {
  const { searchParams } = new URL(request.url);

  return dashboardQuerySchema.safeParse({
    preset: searchParams.get("preset") ?? undefined,
    from: searchParams.get("from") ?? undefined,
    to: searchParams.get("to") ?? undefined,
    apiKeyId: allValues(searchParams, "apiKeyId"),
    deviceId: allValues(searchParams, "deviceId"),
    source: allValues(searchParams, "source"),
    model: allValues(searchParams, "model"),
    projectKey: allValues(searchParams, "projectKey"),
  });
}

export async function GET(request: Request) {
  const session = await getOptionalSession();

  if (!session) {
    return NextResponse.json(
      { error: "UNAUTHORIZED" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const rateLimit = usageDashboardRateLimiter.check(session.user.id);
  if (!rateLimit.allowed) {
    const response = createRateLimitResponse(rateLimit);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }

  const query = parseDashboardParams(request);

  if (!query.success) {
    return NextResponse.json(
      {
        error: "INVALID_QUERY",
        issues: query.error.flatten(),
      },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  let dashboardData: Awaited<ReturnType<typeof getUsageDashboardData>>;
  try {
    dashboardData = await getUsageDashboardData({
      userId: session.user.id,
      query: query.data,
    });
  } catch (error) {
    if (error instanceof InvalidDateRangeError) {
      return NextResponse.json(
        {
          error: "INVALID_QUERY",
          issues: {
            formErrors: [],
            fieldErrors: { from: [error.message] },
          },
        },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    throw error;
  }

  const { dashboard } = dashboardData;

  return NextResponse.json(
    {
      truncated: dashboard.truncated,
      range: {
        from: dashboard.range.from.toISOString(),
        to: dashboard.range.to.toISOString(),
        granularity: dashboard.range.granularity,
        preset: dashboard.range.preset,
        timezone: dashboard.range.timezone,
      },
      overview: dashboard.overview,
      tokenTrend: dashboard.tokenTrend,
      toolTrend: dashboard.toolTrend,
      modelTrend: dashboard.modelTrend,
      activityTrend: dashboard.activityTrend,
      hourlyActivityHeatmap: dashboard.hourlyActivityHeatmap,
      breakdowns: dashboard.breakdowns,
      pricingSummary: dashboard.pricingSummary,
      modelPricingRows: dashboard.modelPricingRows,
      sessions: dashboard.sessions,
      sessionListTotalCount: dashboard.sessionListTotalCount,
      lastSyncedAt: dashboard.lastSyncedAt?.toISOString() ?? null,
    },
    { headers: NO_STORE_HEADERS },
  );
}
