import { prisma } from "@/lib/prisma";
import { withUsageWrite } from "@/lib/usage/write-transaction";
import type { Prisma } from "../../generated/prisma/client";
import {
  ageAllLeaderboardSnapshots,
  collectAffectedLeaderboardDates,
  recomputeLeaderboardUserDays,
} from "./aggregates";
import { startOfShanghaiDay } from "./date";

export type LeaderboardExclusionRecord = {
  id?: string;
  reviewId?: string | null;
  createdById?: string | null;
  reason?: string;
  userId: string;
  source: string | null;
  windowStart: Date | null;
  windowEnd: Date | null;
  active?: boolean;
};

type LeaderboardExclusionReadClient = {
  leaderboardExclusion?: {
    findMany?: typeof prisma.leaderboardExclusion.findMany;
  };
};

const MAX_ENUMERATED_EXCLUSION_DAYS = 366;

export async function getActiveLeaderboardExclusions(
  db: LeaderboardExclusionReadClient = prisma,
  userIds?: string[],
): Promise<LeaderboardExclusionRecord[]> {
  if (!db?.leaderboardExclusion?.findMany) {
    return [];
  }

  if (userIds && userIds.length === 0) {
    return [];
  }

  return db.leaderboardExclusion.findMany({
    where: {
      active: true,
      ...(userIds ? { userId: { in: userIds } } : {}),
    },
  });
}

function matchesExclusionBounds(
  exclusion: LeaderboardExclusionRecord,
  input: { userId: string; source: string; timestamp: Date },
): boolean {
  if (exclusion.userId !== input.userId) {
    return false;
  }

  if (exclusion.source !== null && exclusion.source !== input.source) {
    return false;
  }

  const ts = input.timestamp.getTime();
  if (exclusion.windowStart !== null && ts < exclusion.windowStart.getTime()) {
    return false;
  }

  if (exclusion.windowEnd !== null && ts > exclusion.windowEnd.getTime()) {
    return false;
  }

  return true;
}

export function isBucketExcludedFromLeaderboard(
  bucket: { userId: string; source: string; bucketStart: Date },
  exclusions: readonly LeaderboardExclusionRecord[],
): boolean {
  if (exclusions.length === 0) {
    return false;
  }

  return exclusions.some((exclusion) =>
    matchesExclusionBounds(exclusion, {
      userId: bucket.userId,
      source: bucket.source,
      timestamp: bucket.bucketStart,
    }),
  );
}

export function isSessionExcludedFromLeaderboard(
  session: { userId: string; source: string; firstMessageAt: Date },
  exclusions: readonly LeaderboardExclusionRecord[],
): boolean {
  if (exclusions.length === 0) {
    return false;
  }

  return exclusions.some((exclusion) =>
    matchesExclusionBounds(exclusion, {
      userId: session.userId,
      source: session.source,
      timestamp: session.firstMessageAt,
    }),
  );
}

export function isWholeAccountExcludedFromLeaderboard(
  userId: string,
  exclusions: readonly LeaderboardExclusionRecord[],
): boolean {
  if (exclusions.length === 0) {
    return false;
  }

  return exclusions.some(
    (exclusion) =>
      exclusion.userId === userId &&
      exclusion.source === null &&
      exclusion.windowStart === null &&
      exclusion.windowEnd === null,
  );
}

/**
 * Determine whether two bounded moderation windows represent substantially the
 * same anomaly window (for example, multi-batch slices of one backfill or an
 * existing backfill window extended by a few new 30-minute buckets).
 *
 * Requires both >=80% coverage of the shorter window and >=50% coverage of the
 * longer window so a tiny localized spike inside an old multi-week window is
 * still treated as its own distinct review.
 */
export function isSubstantiallyOverlappingWindow(
  aStart: Date | null | undefined,
  aEnd: Date | null | undefined,
  bStart: Date | null | undefined,
  bEnd: Date | null | undefined,
): boolean {
  if (!aStart || !aEnd || !bStart || !bEnd) {
    return false;
  }

  const a0 = Math.min(aStart.getTime(), aEnd.getTime());
  const a1 = Math.max(aStart.getTime(), aEnd.getTime());
  const b0 = Math.min(bStart.getTime(), bEnd.getTime());
  const b1 = Math.max(bStart.getTime(), bEnd.getTime());

  if (
    !Number.isFinite(a0) ||
    !Number.isFinite(a1) ||
    !Number.isFinite(b0) ||
    !Number.isFinite(b1)
  ) {
    return false;
  }

  if (a0 === b0 && a1 === b1) {
    return true;
  }

  const overlapStart = Math.max(a0, b0);
  const overlapEnd = Math.min(a1, b1);
  if (overlapEnd < overlapStart) {
    return false;
  }

  const overlapMs = overlapEnd - overlapStart;
  const aSpan = a1 - a0;
  const bSpan = b1 - b0;
  const minSpan = Math.min(aSpan, bSpan);
  const maxSpan = Math.max(aSpan, bSpan);

  if (minSpan === 0 || maxSpan === 0) {
    return false;
  }

  return overlapMs / minSpan >= 0.8 && overlapMs / maxSpan >= 0.5;
}

/**
 * Build a Prisma `NOT` predicate for `usageBucket.groupBy` / `findMany`
 * that excludes all buckets covered by active `LeaderboardExclusion` rules.
 * Returns `undefined` when there are no active exclusions (zero overhead).
 */
export function buildLeaderboardExclusionBucketNotWhere(
  exclusions: readonly LeaderboardExclusionRecord[],
): Prisma.UsageBucketWhereInput | undefined {
  if (exclusions.length === 0) {
    return undefined;
  }

  const predicates: Prisma.UsageBucketWhereInput[] = exclusions.map(
    (exclusion) => ({
      userId: exclusion.userId,
      ...(exclusion.source !== null ? { source: exclusion.source } : {}),
      ...(exclusion.windowStart !== null || exclusion.windowEnd !== null
        ? {
            bucketStart: {
              ...(exclusion.windowStart !== null
                ? { gte: exclusion.windowStart }
                : {}),
              ...(exclusion.windowEnd !== null
                ? { lte: exclusion.windowEnd }
                : {}),
            },
          }
        : {}),
    }),
  );

  return predicates.length === 1 ? predicates[0] : { OR: predicates };
}

function enumerateShanghaiDaysBetween(start: Date, end: Date): Date[] | null {
  const firstDay = startOfShanghaiDay(start);
  const lastDay = startOfShanghaiDay(end);
  if (firstDay.getTime() > lastDay.getTime()) {
    return [];
  }

  const dates: Date[] = [];
  const cursor = new Date(firstDay.getTime());
  while (cursor.getTime() <= lastDay.getTime()) {
    if (dates.length >= MAX_ENUMERATED_EXCLUSION_DAYS) {
      return null;
    }
    dates.push(new Date(cursor.getTime()));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

async function resolveDatesForExclusionRecompute(
  db: Prisma.TransactionClient,
  input: {
    userId: string;
    windowStart: Date | null;
    windowEnd: Date | null;
    includeRawUsageTables: boolean;
  },
): Promise<Date[]> {
  if (input.windowStart && input.windowEnd) {
    const enumerated = enumerateShanghaiDaysBetween(
      input.windowStart,
      input.windowEnd,
    );
    if (enumerated !== null) {
      return enumerated;
    }
  }

  if (input.includeRawUsageTables) {
    const bucketRange =
      input.windowStart || input.windowEnd
        ? {
            bucketStart: {
              ...(input.windowStart ? { gte: input.windowStart } : {}),
              ...(input.windowEnd ? { lte: input.windowEnd } : {}),
            },
          }
        : {};
    const sessionRange =
      input.windowStart || input.windowEnd
        ? {
            firstMessageAt: {
              ...(input.windowStart ? { gte: input.windowStart } : {}),
              ...(input.windowEnd ? { lte: input.windowEnd } : {}),
            },
          }
        : {};

    const [buckets, sessions] = await Promise.all([
      db.usageBucket.findMany({
        where: { userId: input.userId, ...bucketRange },
        select: { bucketStart: true },
      }),
      db.usageSession.findMany({
        where: { userId: input.userId, ...sessionRange },
        select: { firstMessageAt: true },
      }),
    ]);

    return collectAffectedLeaderboardDates({
      bucketStarts: buckets.map((b) => b.bucketStart),
      sessionStarts: sessions.map((s) => s.firstMessageAt),
    });
  }

  const statDateRange =
    input.windowStart || input.windowEnd
      ? {
          statDate: {
            ...(input.windowStart
              ? { gte: startOfShanghaiDay(input.windowStart) }
              : {}),
            ...(input.windowEnd
              ? { lte: startOfShanghaiDay(input.windowEnd) }
              : {}),
          },
        }
      : {};

  const existingDays = await db.leaderboardUserDay.findMany({
    where: {
      userId: input.userId,
      ...statDateRange,
    },
    select: { statDate: true },
  });

  return existingDays.map((row) => row.statDate);
}

// 窗口内容在模型调用期间可能被管理员改变。让同日的旧任务重新读取当前可计分用量。
async function invalidateWindowReviews(
  db: Prisma.TransactionClient,
  exclusion: LeaderboardExclusionRecord,
) {
  const { userId, source, windowStart, windowEnd } = exclusion;
  await db.moderationJob.updateMany({
    where: {
      userId,
      source: source ?? undefined,
      statDate: {
        gte: windowStart ? startOfShanghaiDay(windowStart) : undefined,
        lte: windowEnd ? startOfShanghaiDay(windowEnd) : undefined,
      },
    },
    data: {
      revision: { increment: 1 },
      attempts: 0,
      lastError: null,
      availableAt: new Date(),
    },
  });
}

type ExclusionInput = {
  userId: string;
  source?: string | null;
  windowStart?: Date | null;
  windowEnd?: Date | null;
  reason: string;
  reviewId?: string | null;
  createdById?: string | null;
};

export async function applyLeaderboardExclusionAndRecompute(
  input: ExclusionInput,
  tx?: Prisma.TransactionClient,
) {
  if (tx) return applyExclusion(input, tx);
  return withUsageWrite(input.userId, (db) => applyExclusion(input, db));
}

async function applyExclusion(
  input: ExclusionInput,
  db: Prisma.TransactionClient,
) {
  const exclusion = await db.leaderboardExclusion.create({
    data: {
      userId: input.userId,
      source: input.source ?? null,
      windowStart: input.windowStart ?? null,
      windowEnd: input.windowEnd ?? null,
      reason: input.reason,
      reviewId: input.reviewId ?? null,
      createdById: input.createdById ?? null,
      active: true,
    },
  });

  const isWholeAccount =
    exclusion.source === null &&
    exclusion.windowStart === null &&
    exclusion.windowEnd === null;

  if (isWholeAccount) {
    await db.leaderboardUserDay.deleteMany({
      where: { userId: exclusion.userId },
    });
  } else {
    const dates = await resolveDatesForExclusionRecompute(db, {
      userId: exclusion.userId,
      windowStart: exclusion.windowStart,
      windowEnd: exclusion.windowEnd,
      includeRawUsageTables: false,
    });
    if (dates.length > 0) {
      await recomputeLeaderboardUserDays(db, {
        userId: exclusion.userId,
        dates,
      });
    }
  }

  await invalidateWindowReviews(db, exclusion);
  await ageAllLeaderboardSnapshots(db, new Date(), true);
  return exclusion;
}

export async function revokeLeaderboardExclusionAndRecompute(
  exclusionId: string,
  tx?: Prisma.TransactionClient,
) {
  const existing = await (tx ?? prisma).leaderboardExclusion.findUnique({
    where: { id: exclusionId },
  });

  if (!existing) {
    return null;
  }

  if (tx) return revokeExclusion(exclusionId, tx);
  return withUsageWrite(existing.userId, (db) =>
    revokeExclusion(exclusionId, db),
  );
}

async function revokeExclusion(
  exclusionId: string,
  db: Prisma.TransactionClient,
) {
  const updated = await db.leaderboardExclusion.update({
    where: { id: exclusionId },
    data: { active: false },
  });

  const dates = await resolveDatesForExclusionRecompute(db, {
    userId: updated.userId,
    windowStart: updated.windowStart,
    windowEnd: updated.windowEnd,
    includeRawUsageTables: true,
  });

  if (dates.length > 0) {
    await recomputeLeaderboardUserDays(db, {
      userId: updated.userId,
      dates,
    });
  }

  await invalidateWindowReviews(db, updated);
  await ageAllLeaderboardSnapshots(db, new Date(), true);
  return updated;
}

/**
 * Expand an existing active windowed exclusion tied to `reviewId` when a
 * substantially overlapping ingest batch widens the review's window, avoiding
 * duplicate overlapping exclusion rows while keeping leaderboard totals synced.
 */
export async function extendReviewExclusionWindowAndRecompute(
  input: {
    userId: string;
    source: string;
    reviewId: string;
    windowStart: Date;
    windowEnd: Date;
    reason?: string;
  },
  db: Prisma.TransactionClient,
) {
  const activeExclusions = await db.leaderboardExclusion.findMany({
    where: {
      userId: input.userId,
      source: input.source,
      reviewId: input.reviewId,
      createdById: null,
      active: true,
    },
  });

  const updatedRows = [];
  for (const exclusion of activeExclusions) {
    if (!exclusion.windowStart || !exclusion.windowEnd) {
      continue;
    }

    const nextStart =
      input.windowStart.getTime() < exclusion.windowStart.getTime()
        ? input.windowStart
        : exclusion.windowStart;
    const nextEnd =
      input.windowEnd.getTime() > exclusion.windowEnd.getTime()
        ? input.windowEnd
        : exclusion.windowEnd;

    if (
      nextStart.getTime() === exclusion.windowStart.getTime() &&
      nextEnd.getTime() === exclusion.windowEnd.getTime()
    ) {
      if (input.reason && input.reason !== exclusion.reason) {
        await db.leaderboardExclusion.update({
          where: { id: exclusion.id },
          data: { reason: input.reason },
        });
      }
      continue;
    }

    const updated = await db.leaderboardExclusion.update({
      where: { id: exclusion.id },
      data: {
        windowStart: nextStart,
        windowEnd: nextEnd,
        reason: input.reason,
      },
    });
    await invalidateWindowReviews(db, updated);
    updatedRows.push(updated);

    const dates = await resolveDatesForExclusionRecompute(db, {
      userId: updated.userId,
      windowStart: nextStart,
      windowEnd: nextEnd,
      includeRawUsageTables: false,
    });
    if (dates.length > 0) {
      await recomputeLeaderboardUserDays(db, {
        userId: updated.userId,
        dates,
      });
    }
  }

  if (updatedRows.length > 0) {
    await ageAllLeaderboardSnapshots(db, new Date(), true);
  }

  return updatedRows;
}
