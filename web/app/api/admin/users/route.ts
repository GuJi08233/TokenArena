import { NextResponse } from "next/server";
import { isEnvAdmin, requireAdminApiSession } from "@/lib/admin-auth";
import { prisma } from "@/lib/prisma";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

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

export async function GET(request: Request) {
  const auth = await requireAdminApiSession();
  if (!auth.ok) {
    return auth.response;
  }

  const url = new URL(request.url);
  const query = url.searchParams.get("q")?.trim() ?? "";
  const limit = parseLimit(url.searchParams.get("limit"));
  const offset = parseOffset(url.searchParams.get("offset"));

  const where = query
    ? {
        OR: [
          { username: { contains: query, mode: "insensitive" as const } },
          { name: { contains: query, mode: "insensitive" as const } },
          { email: { contains: query, mode: "insensitive" as const } },
        ],
      }
    : undefined;

  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where,
      orderBy: { createdAt: "desc" },
      ...(offset > 0 ? { skip: offset } : {}),
      take: limit,
      select: {
        id: true,
        name: true,
        username: true,
        email: true,
        role: true,
        createdAt: true,
        leaderboardExclusions: {
          where: { active: true },
          select: {
            id: true,
            source: true,
            windowStart: true,
            windowEnd: true,
          },
        },
        _count: {
          select: {
            anomalyReviews: true,
          },
        },
      },
    }),
    prisma.user.count({ where }),
  ]);

  const payload = users.map((user) => {
    const wholeAccountExclusion = user.leaderboardExclusions.find(
      (exclusion) =>
        exclusion.source === null &&
        exclusion.windowStart === null &&
        exclusion.windowEnd === null,
    );

    return {
      id: user.id,
      name: user.name,
      username: user.username,
      email: user.email,
      role: user.role,
      isEnvAdmin: isEnvAdmin({ email: user.email, username: user.username }),
      createdAt: user.createdAt.toISOString(),
      activeExclusionsCount: user.leaderboardExclusions.length,
      activeWholeAccountExclusionId: wholeAccountExclusion?.id ?? null,
      recentReviewCount: user._count.anomalyReviews,
    };
  });

  return NextResponse.json(
    {
      users: payload,
      total,
      hasMore: offset + payload.length < total,
      limit,
      offset,
    },
    { headers: NO_STORE_HEADERS },
  );
}
