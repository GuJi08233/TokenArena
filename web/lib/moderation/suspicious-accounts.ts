import { prisma } from "@/lib/prisma";
import { Prisma } from "../../generated/prisma/client";

export const SUSPICIOUS_ACCOUNT_RECOMMEND_FRAUD_WINDOWS = 3;
export const SUSPICIOUS_ACCOUNT_RECOMMEND_TOTAL_QUARANTINED = 5;

export type SuspiciousAccountFilter =
  | "pending"
  | "recommended"
  | "excluded"
  | "all";

export type SuspiciousAccountItem = {
  user: {
    id: string;
    name: string;
    username: string;
    email: string;
    image: string | null;
    createdAt: string;
  };
  quarantinedCount: number;
  fraudQuarantinedCount: number;
  fraudFlaggedCount: number;
  parserBugCount: number;
  pendingReviewCount: number;
  totalReviewCount: number;
  maxQuarantineProb: number;
  latestReviewAt: string | null;
  activeWindowExclusionsCount: number;
  isWholeAccountExcluded: boolean;
  activeWholeAccountExclusionId: string | null;
  recommendedWholeExclude: boolean;
};

export type SuspiciousAccountCounts = {
  pending: number;
  recommended: number;
  excluded: number;
  all: number;
};

export type SuspiciousAccountsResult = {
  accounts: SuspiciousAccountItem[];
  counts: SuspiciousAccountCounts;
  total: number;
  hasMore: boolean;
  limit: number;
  offset: number;
};

type SuspiciousAccountRawRow = {
  userId: string;
  name: string;
  username: string;
  email: string;
  image: string | null;
  userCreatedAt: Date | string;
  quarantinedCount: bigint | number | null;
  fraudQuarantinedCount: bigint | number | null;
  fraudFlaggedCount: bigint | number | null;
  parserBugCount: bigint | number | null;
  pendingReviewCount: bigint | number | null;
  totalReviewCount: bigint | number | null;
  maxQuarantineProb: number | null;
  latestReviewAt: Date | string | null;
  activeWindowExclusionsCount: bigint | number | null;
  activeWholeAccountExclusionId: string | null;
};

function toIsoStringOrNull(
  value: Date | string | null | undefined,
): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function toIsoString(value: Date | string): string {
  return toIsoStringOrNull(value) ?? new Date(0).toISOString();
}

function matchesFilter(
  item: SuspiciousAccountItem,
  filter: SuspiciousAccountFilter,
): boolean {
  switch (filter) {
    case "pending":
      return !item.isWholeAccountExcluded;
    case "recommended":
      return item.recommendedWholeExclude;
    case "excluded":
      return item.isWholeAccountExcluded;
    case "all":
      return true;
  }
}

function matchesQuery(item: SuspiciousAccountItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    item.user.username.toLowerCase().includes(q) ||
    item.user.name.toLowerCase().includes(q) ||
    item.user.email.toLowerCase().includes(q) ||
    item.user.id.toLowerCase() === q
  );
}

export async function listSuspiciousAccounts(input: {
  filter: SuspiciousAccountFilter;
  query?: string;
  limit?: number;
  offset?: number;
}): Promise<SuspiciousAccountsResult> {
  const limit = Math.min(100, Math.max(1, input.limit ?? 50));
  const offset = Math.max(0, input.offset ?? 0);
  const query = input.query?.trim() ?? "";

  if (typeof prisma.$queryRaw !== "function") {
    return {
      accounts: [],
      counts: { pending: 0, recommended: 0, excluded: 0, all: 0 },
      total: 0,
      hasMore: false,
      limit,
      offset,
    };
  }

  const rows = await prisma.$queryRaw<SuspiciousAccountRawRow[]>(Prisma.sql`
    WITH review_stats AS (
      SELECT
        r."userId" AS "userId",
        COUNT(*) FILTER (WHERE r."status" = 'quarantined')::bigint AS "quarantinedCount",
        COUNT(*) FILTER (WHERE r."status" = 'quarantined' AND r."consensusVerdict" = 'suspected_fraud')::bigint AS "fraudQuarantinedCount",
        COUNT(*) FILTER (WHERE r."consensusVerdict" = 'suspected_fraud' AND r."status" <> 'approved')::bigint AS "fraudFlaggedCount",
        COUNT(*) FILTER (WHERE r."consensusVerdict" = 'parser_bug')::bigint AS "parserBugCount",
        COUNT(*) FILTER (WHERE r."status" = 'pending_review' AND r."archivedAt" IS NULL)::bigint AS "pendingReviewCount",
        COUNT(*)::bigint AS "totalReviewCount",
        COALESCE(MAX(r."maxQuarantineProb"), 0)::double precision AS "maxQuarantineProb",
        MAX(r."createdAt") AS "latestReviewAt"
      FROM "usage_anomaly_review" r
      GROUP BY r."userId"
    ),
    exclusion_stats AS (
      SELECT
        e."userId" AS "userId",
        COUNT(*) FILTER (
          WHERE e."active" = true
            AND (e."source" IS NOT NULL OR e."windowStart" IS NOT NULL OR e."windowEnd" IS NOT NULL)
        )::bigint AS "activeWindowExclusionsCount",
        MAX(e."id") FILTER (
          WHERE e."active" = true
            AND e."source" IS NULL
            AND e."windowStart" IS NULL
            AND e."windowEnd" IS NULL
        ) AS "activeWholeAccountExclusionId"
      FROM "leaderboard_exclusion" e
      WHERE e."active" = true
      GROUP BY e."userId"
    )
    SELECT
      u."id" AS "userId",
      u."name" AS "name",
      u."username" AS "username",
      u."email" AS "email",
      u."image" AS "image",
      u."createdAt" AS "userCreatedAt",
      COALESCE(rs."quarantinedCount", 0) AS "quarantinedCount",
      COALESCE(rs."fraudQuarantinedCount", 0) AS "fraudQuarantinedCount",
      COALESCE(rs."fraudFlaggedCount", 0) AS "fraudFlaggedCount",
      COALESCE(rs."parserBugCount", 0) AS "parserBugCount",
      COALESCE(rs."pendingReviewCount", 0) AS "pendingReviewCount",
      COALESCE(rs."totalReviewCount", 0) AS "totalReviewCount",
      COALESCE(rs."maxQuarantineProb", 0) AS "maxQuarantineProb",
      rs."latestReviewAt" AS "latestReviewAt",
      COALESCE(es."activeWindowExclusionsCount", 0) AS "activeWindowExclusionsCount",
      es."activeWholeAccountExclusionId" AS "activeWholeAccountExclusionId"
    FROM "user" u
    LEFT JOIN review_stats rs ON rs."userId" = u."id"
    LEFT JOIN exclusion_stats es ON es."userId" = u."id"
    WHERE
      COALESCE(rs."quarantinedCount", 0) > 0
      OR COALESCE(rs."fraudFlaggedCount", 0) > 0
      OR COALESCE(rs."pendingReviewCount", 0) > 0
      OR es."activeWholeAccountExclusionId" IS NOT NULL
  `);

  const allItems: SuspiciousAccountItem[] = rows.map((row) => {
    const quarantinedCount = Number(row.quarantinedCount ?? 0);
    const fraudQuarantinedCount = Number(row.fraudQuarantinedCount ?? 0);
    const fraudFlaggedCount = Number(row.fraudFlaggedCount ?? 0);
    const parserBugCount = Number(row.parserBugCount ?? 0);
    const pendingReviewCount = Number(row.pendingReviewCount ?? 0);
    const totalReviewCount = Number(row.totalReviewCount ?? 0);
    const maxQuarantineProb = Number(row.maxQuarantineProb ?? 0);
    const activeWindowExclusionsCount = Number(
      row.activeWindowExclusionsCount ?? 0,
    );
    const activeWholeAccountExclusionId =
      row.activeWholeAccountExclusionId ?? null;
    const isWholeAccountExcluded = Boolean(activeWholeAccountExclusionId);
    const recommendedWholeExclude =
      !isWholeAccountExcluded &&
      (fraudQuarantinedCount >= SUSPICIOUS_ACCOUNT_RECOMMEND_FRAUD_WINDOWS ||
        quarantinedCount >= SUSPICIOUS_ACCOUNT_RECOMMEND_TOTAL_QUARANTINED);

    return {
      user: {
        id: row.userId,
        name: row.name,
        username: row.username,
        email: row.email,
        image: row.image,
        createdAt: toIsoString(row.userCreatedAt),
      },
      quarantinedCount,
      fraudQuarantinedCount,
      fraudFlaggedCount,
      parserBugCount,
      pendingReviewCount,
      totalReviewCount,
      maxQuarantineProb,
      latestReviewAt: toIsoStringOrNull(row.latestReviewAt),
      activeWindowExclusionsCount,
      isWholeAccountExcluded,
      activeWholeAccountExclusionId,
      recommendedWholeExclude,
    };
  });

  allItems.sort((a, b) => {
    if (a.recommendedWholeExclude !== b.recommendedWholeExclude) {
      return a.recommendedWholeExclude ? -1 : 1;
    }
    if (a.fraudQuarantinedCount !== b.fraudQuarantinedCount) {
      return b.fraudQuarantinedCount - a.fraudQuarantinedCount;
    }
    if (a.quarantinedCount !== b.quarantinedCount) {
      return b.quarantinedCount - a.quarantinedCount;
    }
    const aTime = a.latestReviewAt ? Date.parse(a.latestReviewAt) : 0;
    const bTime = b.latestReviewAt ? Date.parse(b.latestReviewAt) : 0;
    return bTime - aTime;
  });

  const counts: SuspiciousAccountCounts = {
    pending: 0,
    recommended: 0,
    excluded: 0,
    all: allItems.length,
  };

  for (const item of allItems) {
    if (item.isWholeAccountExcluded) {
      counts.excluded += 1;
    } else {
      counts.pending += 1;
    }
    if (item.recommendedWholeExclude) {
      counts.recommended += 1;
    }
  }

  const filtered = allItems.filter(
    (item) => matchesFilter(item, input.filter) && matchesQuery(item, query),
  );
  const total = filtered.length;
  const accounts = filtered.slice(offset, offset + limit);

  return {
    accounts,
    counts,
    total,
    hasMore: offset + accounts.length < total,
    limit,
    offset,
  };
}
