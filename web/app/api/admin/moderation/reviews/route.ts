import { NextResponse } from "next/server";
import { requireAdminApiSession } from "@/lib/admin-auth";
import { prisma } from "@/lib/prisma";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

const VALID_STATUSES = new Set([
  "all",
  "shadow",
  "pending_review",
  "quarantined",
  "approved",
] as const);

type FilterStatus =
  | "all"
  | "shadow"
  | "pending_review"
  | "quarantined"
  | "approved";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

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

  const reviews = await prisma.usageAnomalyReview.findMany({
    where: status === "all" ? undefined : { status },
    orderBy: { createdAt: "desc" },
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
  });

  return NextResponse.json({ reviews }, { headers: NO_STORE_HEADERS });
}
