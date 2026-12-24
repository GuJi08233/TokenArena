import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdminApiSession } from "@/lib/admin-auth";
import {
  applyLeaderboardExclusionAndRecompute,
  isSubstantiallyOverlappingWindow,
  revokeLeaderboardExclusionAndRecompute,
} from "@/lib/leaderboard/exclusions";
import { prisma } from "@/lib/prisma";
import { withUsageWrite } from "@/lib/usage/write-transaction";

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

  const owner = await prisma.usageAnomalyReview.findUnique({
    where: { id },
    select: { userId: true },
  });
  if (!owner)
    return NextResponse.json(
      { error: "REVIEW_NOT_FOUND" },
      { status: 404, headers: NO_STORE_HEADERS },
    );
  return withUsageWrite(owner.userId, async (tx) => {
    const existing = await tx.usageAnomalyReview.findUnique({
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

    if (
      parsed.data.action === "archive" ||
      parsed.data.action === "unarchive"
    ) {
      const updated = await tx.usageAnomalyReview.update({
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
      const updated = await tx.usageAnomalyReview.update({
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

      const existingExclusion = await tx.leaderboardExclusion.findFirst({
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
        await applyLeaderboardExclusionAndRecompute(
          {
            userId: existing.userId,
            source: existing.source,
            windowStart: existing.windowStart,
            windowEnd: existing.windowEnd,
            reason: note || existing.triggeredReason || "Quarantined by admin",
            reviewId: existing.id,
            createdById: auth.session.user.id,
          },
          tx,
        );
      }

      return NextResponse.json(
        { review: updated },
        { headers: NO_STORE_HEADERS },
      );
    }

    const updated = await tx.usageAnomalyReview.update({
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

    const activeUserExclusions = await tx.leaderboardExclusion.findMany({
      where: {
        userId: existing.userId,
        active: true,
      },
      select: {
        id: true,
        reviewId: true,
        source: true,
        windowStart: true,
        windowEnd: true,
      },
    });

    const exclusionsToRevoke = activeUserExclusions.filter(
      (exclusion) =>
        exclusion.reviewId === existing.id ||
        (existing.windowStart !== null &&
          existing.windowEnd !== null &&
          exclusion.source === existing.source &&
          exclusion.windowStart !== null &&
          exclusion.windowEnd !== null &&
          isSubstantiallyOverlappingWindow(
            exclusion.windowStart,
            exclusion.windowEnd,
            existing.windowStart,
            existing.windowEnd,
          )),
    );

    for (const exclusion of exclusionsToRevoke) {
      await revokeLeaderboardExclusionAndRecompute(exclusion.id, tx);
    }

    if (
      existing.windowStart !== null &&
      existing.windowEnd !== null &&
      typeof tx.usageAnomalyReview.findMany === "function" &&
      typeof tx.usageAnomalyReview.updateMany === "function"
    ) {
      const siblingCandidates = await tx.usageAnomalyReview.findMany({
        where: {
          id: { not: existing.id },
          userId: existing.userId,
          source: existing.source,
          status: "quarantined",
          archivedAt: null,
          windowStart: { lte: existing.windowEnd },
          windowEnd: { gte: existing.windowStart },
        },
        select: {
          id: true,
          windowStart: true,
          windowEnd: true,
        },
      });
      const siblingIds = siblingCandidates
        .filter((candidate) =>
          isSubstantiallyOverlappingWindow(
            candidate.windowStart,
            candidate.windowEnd,
            existing.windowStart,
            existing.windowEnd,
          ),
        )
        .map((candidate) => candidate.id);

      if (siblingIds.length > 0) {
        await tx.usageAnomalyReview.updateMany({
          where: { id: { in: siblingIds } },
          data: {
            status: "approved",
            reviewedById: auth.session.user.id,
            reviewedAt: now,
            reviewNote:
              note ?? `Approved with overlapping review ${existing.id}`,
            archivedAt: now,
          },
        });
      }
    }

    return NextResponse.json(
      { review: updated },
      { headers: NO_STORE_HEADERS },
    );
  });
}
