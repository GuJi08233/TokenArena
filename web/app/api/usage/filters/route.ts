import { NextResponse } from "next/server";

import { createRateLimitResponse } from "@/lib/rate-limit";
import { getOptionalSession } from "@/lib/session";
import { filterOptionsQuerySchema } from "@/lib/usage/contracts";
import { usageFiltersRateLimiter } from "@/lib/usage/dashboard.server";
import {
  InvalidDateRangeError,
  resolveDashboardRange,
} from "@/lib/usage/date-range";
import { getUsagePreference } from "@/lib/usage/preferences";
import { getFilterOptions, getLastSyncedAt } from "@/lib/usage/queries";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export async function GET(request: Request) {
  const session = await getOptionalSession();

  if (!session) {
    return NextResponse.json(
      { error: "UNAUTHORIZED" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const rateLimit = usageFiltersRateLimiter.check(session.user.id);
  if (!rateLimit.allowed) {
    const response = createRateLimitResponse(rateLimit);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }

  let range: { from: Date; to: Date } | undefined;

  const { searchParams } = new URL(request.url);
  const hasRangeParams =
    searchParams.has("preset") ||
    searchParams.has("from") ||
    searchParams.has("to");

  if (hasRangeParams) {
    const parsed = filterOptionsQuerySchema.safeParse({
      preset: searchParams.get("preset") ?? undefined,
      from: searchParams.get("from") ?? undefined,
      to: searchParams.get("to") ?? undefined,
    });

    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "INVALID_QUERY",
          issues: parsed.error.flatten(),
        },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const preference = await getUsagePreference(session.user.id);
    try {
      range = resolveDashboardRange({
        preset: parsed.data.preset,
        from: parsed.data.from,
        to: parsed.data.to,
        timezone: preference.timezone,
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
  }

  const [filters, lastSyncedAt] = await Promise.all([
    getFilterOptions(session.user.id, range ? { range } : undefined),
    getLastSyncedAt(session.user.id),
  ]);

  return NextResponse.json(
    {
      ...filters,
      lastSyncedAt: lastSyncedAt?.toISOString() ?? null,
    },
    { headers: NO_STORE_HEADERS },
  );
}
