import { NextResponse } from "next/server";
import { requireAdminApiSession } from "@/lib/admin-auth";
import {
  autoArchiveStaleAnomalyReviews,
  getModerationReviewCounts,
  type ModerationReviewCounts,
} from "@/lib/moderation/review-archive";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "../../../../../generated/prisma/client";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

const VALID_STATUSES = new Set([
  "active",
  "all",
  "shadow",
  "pending_review",
  "quarantined",
  "approved",
  "archived",
] as const);

type FilterStatus =
  | "active"
  | "all"
  | "shadow"
  | "pending_review"
  | "quarantined"
  | "approved"
  | "archived";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_QUERY_LENGTH = 100;

function parseStatus(raw: string | null): FilterStatus | null {
  if (!raw) {
    return "all";
  }
  return VALID_STATUSES.has(raw as FilterStatus) ? (raw as FilterStatus) : null;
}

function parseLimit(raw: string | null): number {
  if (!raw) {
    return DEFAULT_LIMIT;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_LIMIT;
  }
  return Math.min(MAX_LIMIT, parsed);
}

function parseOffset(raw: string | null): number {
  if (!raw) {
    return 0;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return 0;
  }
  return parsed;
}

function buildStatusWhereClause(
  status: FilterStatus,
): Prisma.UsageAnomalyReviewWhereInput | undefined {
  switch (status) {
    case "all":
      return undefined;
    case "active":
      return { archivedAt: null };
    case "archived":
      return { archivedAt: { not: null } };
    case "approved":
      return { status: "approved" as const };
    default:
      return { status, archivedAt: null };
  }
}

function buildWhereClause(
  status: FilterStatus,
  query: string,
): Prisma.UsageAnomalyReviewWhereInput | undefined {
  const statusWhere = buildStatusWhereClause(status);
  if (!query) {
    return statusWhere;
  }

  const userWhere: Prisma.UsageAnomalyReviewWhereInput = {
    user: {
      OR: [
        { username: { contains: query, mode: "insensitive" } },
        { name: { contains: query, mode: "insensitive" } },
        { id: query },
      ],
    },
  };

  return statusWhere ? { ...statusWhere, ...userWhere } : userWhere;
}

function deriveCountFromSummary(
  status: FilterStatus,
  counts: ModerationReviewCounts | null,
): number | null {
  if (!counts) {
    return null;
  }
  switch (status) {
    case "active":
      return counts.active;
    case "pending_review":
      return counts.pending_review;
    case "shadow":
      return counts.shadow;
    case "quarantined":
      return counts.quarantined;
    case "approved":
      return counts.approved;
    case "archived":
      return counts.archived;
    case "all":
      return counts.active + counts.archived;
  }
}

export async function GET(request: Request) {
  const auth = await requireAdminApiSession();
  if (!auth.ok) {
    return auth.response;
  }

  const url = new URL(request.url);
  const status = parseStatus(url.searchParams.get("status"));
  if (!status) {
    return NextResponse.json(
      { error: "INVALID_STATUS" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const limit = parseLimit(url.searchParams.get("limit"));
  const offset = parseOffset(url.searchParams.get("offset"));
  const query = (url.searchParams.get("q")?.trim() ?? "").slice(
    0,
    MAX_QUERY_LENGTH,
  );
  const where = buildWhereClause(status, query);

  const sweep = await autoArchiveStaleAnomalyReviews();

  const canCount = typeof prisma.usageAnomalyReview?.count === "function";

  const [reviews, counts, matchedTotal, [jobs]] = await Promise.all([
    prisma.usageAnomalyReview.findMany({
      where,
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      ...(offset > 0 ? { skip: offset } : {}),
      take: limit,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            username: true,
            image: true,
          },
        },
      },
    }),
    getModerationReviewCounts(),
    canCount
      ? prisma.usageAnomalyReview.count({ where })
      : Promise.resolve(null),
    prisma.$queryRaw<
      Array<{
        total: number;
        running: number;
        retrying: number;
        oldestQueuedAt: Date | null;
      }>
    >`
      SELECT count(*)::int AS total,
        (count(*) FILTER (WHERE "leaseUntil" > timezone('UTC',now())))::int AS running,
        (count(*) FILTER (WHERE attempts > 0))::int AS retrying,
        min("queuedAt") AS "oldestQueuedAt"
      FROM "moderation_job"
    `,
  ]);

  const total =
    matchedTotal ??
    (!query ? deriveCountFromSummary(status, counts) : null) ??
    offset + reviews.length;

  return NextResponse.json(
    {
      reviews,
      jobs,
      counts,
      total,
      hasMore: offset + reviews.length < total,
      limit,
      offset,
      autoArchiveDays: sweep.autoArchiveDays,
      autoArchivedCount: sweep.archivedCount,
    },
    { headers: NO_STORE_HEADERS },
  );
}
