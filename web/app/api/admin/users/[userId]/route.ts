import { NextResponse } from "next/server";
import { z } from "zod";
import { isEnvAdmin, requireAdminApiSession } from "@/lib/admin-auth";
import {
  applyLeaderboardExclusionAndRecompute,
  revokeLeaderboardExclusionAndRecompute,
} from "@/lib/leaderboard/exclusions";
import { prisma } from "@/lib/prisma";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

const patchUserSchema = z.object({
  role: z.enum(["user", "admin"]).optional(),
  leaderboardExcluded: z.boolean().optional(),
  exclusionReason: z.string().trim().max(500).optional(),
});

type RouteContext = {
  params: Promise<{ userId: string }>;
};

export async function PATCH(request: Request, context: RouteContext) {
  const auth = await requireAdminApiSession();
  if (!auth.ok) {
    return auth.response;
  }

  const { userId } = await context.params;
  if (!userId) {
    return NextResponse.json(
      { error: "USER_ID_REQUIRED" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      { error: "INVALID_JSON" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const parsed = patchUserSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "INVALID_PAYLOAD", details: parsed.error.flatten() },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const targetUser = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      username: true,
      email: true,
      role: true,
      createdAt: true,
    },
  });

  if (!targetUser) {
    return NextResponse.json(
      { error: "USER_NOT_FOUND" },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  const targetIsEnvAdmin = isEnvAdmin({
    email: targetUser.email,
    username: targetUser.username,
  });

  if (
    parsed.data.role === "user" &&
    targetUser.id === auth.session.user.id &&
    !targetIsEnvAdmin
  ) {
    return NextResponse.json(
      { error: "CANNOT_DEMOTE_SELF" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  let updatedRole = targetUser.role;
  if (parsed.data.role !== undefined && parsed.data.role !== targetUser.role) {
    const updated = await prisma.user.update({
      where: { id: userId },
      data: { role: parsed.data.role },
      select: { role: true },
    });
    updatedRole = updated.role;
  }

  if (parsed.data.leaderboardExcluded === true) {
    const existingWholeAccount = await prisma.leaderboardExclusion.findFirst({
      where: {
        userId,
        active: true,
        source: null,
        windowStart: null,
        windowEnd: null,
      },
      select: { id: true },
    });

    if (!existingWholeAccount) {
      await applyLeaderboardExclusionAndRecompute({
        userId,
        source: null,
        windowStart: null,
        windowEnd: null,
        reason: parsed.data.exclusionReason || "Excluded by admin",
        createdById: auth.session.user.id,
      });
    }
  } else if (parsed.data.leaderboardExcluded === false) {
    const activeWholeAccountExclusions =
      await prisma.leaderboardExclusion.findMany({
        where: {
          userId,
          active: true,
          source: null,
          windowStart: null,
          windowEnd: null,
        },
        select: { id: true },
      });

    for (const exclusion of activeWholeAccountExclusions) {
      await revokeLeaderboardExclusionAndRecompute(exclusion.id);
    }
  }

  const [activeExclusions, recentReviewCount] = await Promise.all([
    prisma.leaderboardExclusion.findMany({
      where: { userId, active: true },
      select: { id: true, source: true, windowStart: true, windowEnd: true },
    }),
    prisma.usageAnomalyReview.count({
      where: { userId },
    }),
  ]);

  const wholeAccountExclusion = activeExclusions.find(
    (exclusion) =>
      exclusion.source === null &&
      exclusion.windowStart === null &&
      exclusion.windowEnd === null,
  );

  return NextResponse.json(
    {
      user: {
        id: targetUser.id,
        name: targetUser.name,
        username: targetUser.username,
        email: targetUser.email,
        role: updatedRole,
        isEnvAdmin: targetIsEnvAdmin,
        createdAt: targetUser.createdAt.toISOString(),
        activeExclusionsCount: activeExclusions.length,
        activeWholeAccountExclusionId: wholeAccountExclusion?.id ?? null,
        recentReviewCount,
      },
    },
    { headers: NO_STORE_HEADERS },
  );
}
