import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdminApiSession } from "@/lib/admin-auth";
import { startOfShanghaiDay } from "@/lib/leaderboard/date";
import {
  applyLeaderboardExclusionAndRecompute,
  revokeLeaderboardExclusionAndRecompute,
} from "@/lib/leaderboard/exclusions";
import { reviewInputHash } from "@/lib/moderation/anomaly-triage";
import { loadReviewWindow } from "@/lib/moderation/window";
import { prisma } from "@/lib/prisma";
import { withUsageWrite } from "@/lib/usage/write-transaction";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

const reviewActionSchema = z.object({
  action: z.enum(["quarantine", "approve", "dismiss", "archive", "unarchive"]),
  inputHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable()
    .optional(),
  updatedAt: z.iso.datetime().optional(),
  note: z.string().trim().max(1000).optional(),
});

function conflict() {
  return NextResponse.json(
    { error: "REVIEW_CONFLICT" },
    { status: 409, headers: NO_STORE_HEADERS },
  );
}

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

    // 页面上的版本与锁内记录匹配后，还要核对已提交但 worker 尚未消费的新用量。
    if (
      parsed.data.inputHash !== existing.inputHash ||
      parsed.data.updatedAt !== existing.updatedAt.toISOString()
    )
      return conflict();
    if (existing.inputHash) {
      if (!existing.source || !existing.windowStart) return conflict();
      const current = await loadReviewWindow(
        {
          userId: existing.userId,
          source: existing.source,
          statDate: startOfShanghaiDay(existing.windowStart),
        },
        tx,
      );
      if (!current || reviewInputHash(current) !== existing.inputHash)
        return conflict();
    } else if (
      existing.featuresJson &&
      typeof existing.featuresJson === "object" &&
      ("policyHash" in existing.featuresJson ||
        "superseded" in existing.featuresJson)
    ) {
      // 已被新证据撤回的记录即便从归档页重新加载，也不能再执行。
      return conflict();
    } else if (
      existing.windowStart &&
      existing.windowEnd &&
      (await tx.moderationJob.findFirst({
        where: {
          userId: existing.userId,
          source: existing.source ?? undefined,
          statDate: {
            gte: startOfShanghaiDay(existing.windowStart),
            lte: startOfShanghaiDay(existing.windowEnd),
          },
        },
        select: { revision: true },
      }))
    ) {
      // 迁移前的记录尚无用量指纹。窗口已有新任务时，先让 worker 绑定当前证据。
      return conflict();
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
          reviewId: existing.id,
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

    const linked = await tx.leaderboardExclusion.findMany({
      where: {
        userId: existing.userId,
        source: existing.source,
        reviewId: existing.id,
        active: true,
      },
      select: { id: true },
    });
    for (const exclusion of linked) {
      await revokeLeaderboardExclusionAndRecompute(exclusion.id, tx);
    }

    return NextResponse.json(
      { review: updated },
      { headers: NO_STORE_HEADERS },
    );
  });
}
