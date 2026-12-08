import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdminApiSession } from "@/lib/admin-auth";
import {
  applyLeaderboardExclusionAndRecompute,
  revokeLeaderboardExclusionAndRecompute,
} from "@/lib/leaderboard/exclusions";
import { prisma } from "@/lib/prisma";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

const reviewActionSchema = z.object({
  action: z.enum(["quarantine", "approve", "dismiss", "archive", "unarchive"]),
  note: z.string().trim().max(1000).optional(),
});

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function POST(request: Request, context: RouteContext) {
  const auth = await requireAdminApiSession();
  if (!auth.ok) {
    return auth.response;
  }

  const { id } = await context.params;
  if (!id) {
    return NextResponse.json(
      { error: "REVIEW_ID_REQUIRED" },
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

  const parsed = reviewActionSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "INVALID_PAYLOAD", details: parsed.error.flatten() },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const existing = await prisma.usageAnomalyReview.findUnique({
    where: { id },
  });

  if (!existing) {
    return NextResponse.json(
      { error: "REVIEW_NOT_FOUND" },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  }

  const now = new Date();
  const note = parsed.data.note || null;
  const userInclude = {
    user: {
      select: {
        id: true,
        name: true,
        username: true,
        image: true,
      },
    },
  } as const;

  if (parsed.data.action === "archive" || parsed.data.action === "unarchive") {
    const updated = await prisma.usageAnomalyReview.update({
      where: { id },
      data: {
        archivedAt: parsed.data.action === "archive" ? now : null,
      },
      include: userInclude,
    });

    return NextResponse.json(
      { review: updated },
      { headers: NO_STORE_HEADERS },
    );
  }

  if (parsed.data.action === "quarantine") {
    const updated = await prisma.usageAnomalyReview.update({
      where: { id },
      data: {
        status: "quarantined",
        reviewedById: auth.session.user.id,
        reviewedAt: now,
        reviewNote: note,
        archivedAt: null,
      },
      include: userInclude,
    });

    const existingExclusion = await prisma.leaderboardExclusion.findFirst({
      where: {
        userId: existing.userId,
        source: existing.source,
        windowStart: existing.windowStart,
        windowEnd: existing.windowEnd,
        active: true,
      },
      select: { id: true },
    });

    if (!existingExclusion) {
      await applyLeaderboardExclusionAndRecompute({
        userId: existing.userId,
        source: existing.source,
        windowStart: existing.windowStart,
        windowEnd: existing.windowEnd,
        reason: note || existing.triggeredReason || "Quarantined by admin",
        reviewId: existing.id,
        createdById: auth.session.user.id,
      });
    }

    return NextResponse.json(
      { review: updated },
      { headers: NO_STORE_HEADERS },
    );
  }

  const updated = await prisma.usageAnomalyReview.update({
    where: { id },
    data: {
      status: "approved",
      reviewedById: auth.session.user.id,
      reviewedAt: now,
      reviewNote: note,
      archivedAt: now,
    },
    include: userInclude,
  });

  const activeReviewExclusions = await prisma.leaderboardExclusion.findMany({
    where: {
      reviewId: existing.id,
      active: true,
    },
    select: { id: true },
  });

  for (const exclusion of activeReviewExclusions) {
    await revokeLeaderboardExclusionAndRecompute(exclusion.id);
  }

  return NextResponse.json({ review: updated }, { headers: NO_STORE_HEADERS });
}
