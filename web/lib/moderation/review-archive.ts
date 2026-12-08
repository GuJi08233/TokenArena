import { prisma } from "@/lib/prisma";
import {
  DEFAULT_MODERATION_AUTO_ARCHIVE_DAYS,
  getRuntimeSettings,
} from "@/lib/system-settings";
import type { Prisma } from "../../generated/prisma/client";
import { BENIGN_SHADOW_MAX_QUARANTINE_PROB } from "./anomaly-triage";

export type ModerationReviewCounts = {
  active: number;
  pending_review: number;
  shadow: number;
  quarantined: number;
  approved: number;
  archived: number;
};

export type ArchiveBatchScope = "resolved" | "all";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const AUTO_ARCHIVE_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

let lastAutoArchiveSweepAtMs = 0;

export function resetAutoArchiveSweepThrottle() {
  lastAutoArchiveSweepAtMs = 0;
}

/**
 * Lazily archive benign or aged moderation reviews so the active queue stays
 * focused on actionable items.
 *
 * Rules:
 * - `approved` reviews are archived immediately (already cleared).
 * - Benign `shadow` reviews (`legitimate`, 0 quarantine votes, prob < 0.3) are
 *   archived immediately so normal high-volume syncs don't flood the inbox.
 * - `shadow` and `quarantined` reviews older than `autoArchiveDays` are
 *   archived automatically (active `LeaderboardExclusion` records remain intact).
 * - `pending_review` reviews are NEVER auto-archived.
 */
export async function autoArchiveStaleAnomalyReviews(options?: {
  now?: Date;
  force?: boolean;
  autoArchiveDays?: number;
}): Promise<{ archivedCount: number; autoArchiveDays: number }> {
  const now = options?.now ?? new Date();
  const nowMs = now.getTime();

  let autoArchiveDays = options?.autoArchiveDays;
  if (autoArchiveDays === undefined) {
    try {
      const settings = await getRuntimeSettings();
      autoArchiveDays = settings.moderation.autoArchiveDays;
    } catch {
      autoArchiveDays = DEFAULT_MODERATION_AUTO_ARCHIVE_DAYS;
    }
  }

  if (
    !options?.force &&
    nowMs - lastAutoArchiveSweepAtMs < AUTO_ARCHIVE_SWEEP_INTERVAL_MS
  ) {
    return { archivedCount: 0, autoArchiveDays };
  }

  if (!prisma?.usageAnomalyReview?.updateMany) {
    return { archivedCount: 0, autoArchiveDays };
  }

  lastAutoArchiveSweepAtMs = nowMs;
  const cutoff = new Date(nowMs - autoArchiveDays * MS_PER_DAY);

  try {
    const result = await prisma.usageAnomalyReview.updateMany({
      where: {
        archivedAt: null,
        OR: [
          { status: "approved" },
          {
            status: "shadow",
            consensusVerdict: "legitimate",
            votesQuarantine: 0,
            maxQuarantineProb: { lt: BENIGN_SHADOW_MAX_QUARANTINE_PROB },
          },
          {
            status: { in: ["shadow", "quarantined"] },
            createdAt: { lt: cutoff },
          },
        ],
      },
      data: {
        archivedAt: now,
      },
    });

    return { archivedCount: result.count, autoArchiveDays };
  } catch (error) {
    console.error("[moderation] autoArchiveStaleAnomalyReviews failed:", error);
    return { archivedCount: 0, autoArchiveDays };
  }
}

export async function archiveModerationReviewsBatch(
  scope: ArchiveBatchScope,
  now = new Date(),
  options?: { userId?: string },
): Promise<{ archivedCount: number }> {
  if (!prisma?.usageAnomalyReview?.updateMany) {
    return { archivedCount: 0 };
  }

  const userFilter = options?.userId ? { userId: options.userId } : {};

  const where: Prisma.UsageAnomalyReviewWhereInput =
    scope === "all"
      ? { archivedAt: null, ...userFilter }
      : {
          archivedAt: null,
          status: { in: ["approved", "quarantined", "shadow"] },
          ...userFilter,
        };

  const result = await prisma.usageAnomalyReview.updateMany({
    where,
    data: {
      archivedAt: now,
    },
  });

  return { archivedCount: result.count };
}

export async function getModerationReviewCounts(): Promise<ModerationReviewCounts | null> {
  if (
    !prisma?.usageAnomalyReview?.groupBy ||
    !prisma?.usageAnomalyReview?.count
  ) {
    return null;
  }

  const [activeGroups, approvedCount, archivedCount] = await Promise.all([
    prisma.usageAnomalyReview.groupBy({
      by: ["status"],
      where: { archivedAt: null },
      _count: { _all: true },
    }),
    prisma.usageAnomalyReview.count({
      where: { status: "approved" },
    }),
    prisma.usageAnomalyReview.count({
      where: { archivedAt: { not: null } },
    }),
  ]);

  const counts: ModerationReviewCounts = {
    active: 0,
    pending_review: 0,
    shadow: 0,
    quarantined: 0,
    approved: approvedCount,
    archived: archivedCount,
  };

  for (const row of activeGroups) {
    const count = row._count._all;
    counts.active += count;
    if (row.status === "pending_review") {
      counts.pending_review = count;
    } else if (row.status === "shadow") {
      counts.shadow = count;
    } else if (row.status === "quarantined") {
      counts.quarantined = count;
    }
  }

  return counts;
}
