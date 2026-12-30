import { NextResponse } from "next/server";
import { parseAnnualSummaryYear } from "@/lib/annual/date";
import { getAnnualSummaryForUser } from "@/lib/annual/queries";
import { getOptionalSession } from "@/lib/session";

const PRIVATE_NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store",
} as const;

export async function GET(
  _request: Request,
  context: RouteContext<"/api/annual/[year]">,
) {
  const session = await getOptionalSession();

  if (!session) {
    return NextResponse.json(
      { error: "UNAUTHORIZED" },
      { status: 401, headers: PRIVATE_NO_STORE_HEADERS },
    );
  }

  const { year: rawYear } = await context.params;
  const year = parseAnnualSummaryYear(rawYear);

  if (year === null) {
    return NextResponse.json(
      { error: "INVALID_YEAR" },
      { status: 400, headers: PRIVATE_NO_STORE_HEADERS },
    );
  }

  const summary = await getAnnualSummaryForUser({
    userId: session.user.id,
    year,
  });

  if (!summary) {
    return NextResponse.json(
      { error: "NOT_FOUND" },
      { status: 404, headers: PRIVATE_NO_STORE_HEADERS },
    );
  }

  return NextResponse.json(summary, {
    headers: PRIVATE_NO_STORE_HEADERS,
  });
}
