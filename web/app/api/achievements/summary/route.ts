import { after, NextResponse } from "next/server";
import {
  achievementSummaryRateLimiter,
  getStoredAchievementSummary,
  synchronizeAchievementsInBackground,
} from "@/lib/achievements/queries";
import { createRateLimitResponse } from "@/lib/rate-limit";
import { getOptionalSession } from "@/lib/session";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

export async function GET() {
  const session = await getOptionalSession();

  if (!session) {
    return NextResponse.json(
      { error: "UNAUTHORIZED" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const rateLimit = achievementSummaryRateLimiter.check(session.user.id);
  if (!rateLimit.allowed) {
    return createRateLimitResponse(rateLimit);
  }

  const { data, needsRefresh } = await getStoredAchievementSummary(
    session.user.id,
  );

  if (needsRefresh) {
    after(() => synchronizeAchievementsInBackground(session.user.id, "manual"));
  }

  return NextResponse.json(data, { headers: NO_STORE_HEADERS });
}
