import { NextResponse } from "next/server";

import { getOptionalSession } from "@/lib/session";
import { filterOptionsQuerySchema } from "@/lib/usage/contracts";
import { resolveDashboardRange } from "@/lib/usage/date-range";
import { getUsagePreference } from "@/lib/usage/preferences";
import { getFilterOptions, getLastSyncedAt } from "@/lib/usage/queries";

export async function GET(request: Request) {
  const session = await getOptionalSession();

  if (!session) {
    return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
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
        { status: 400 },
      );
    }

    const preference = await getUsagePreference(session.user.id);
    range = resolveDashboardRange({
      preset: parsed.data.preset,
      from: parsed.data.from,
      to: parsed.data.to,
      timezone: preference.timezone,
    });
  }

  const [filters, lastSyncedAt] = await Promise.all([
    getFilterOptions(session.user.id, range ? { range } : undefined),
    getLastSyncedAt(session.user.id),
  ]);

  return NextResponse.json({
    ...filters,
    lastSyncedAt: lastSyncedAt?.toISOString() ?? null,
  });
}
