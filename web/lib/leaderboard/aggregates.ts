import { prisma } from "@/lib/prisma";
import {
  countToPgInteger,
  tokenCountToBigInt,
  tokenCountToNumber,
} from "@/lib/token-counts";
import { getLeaderboardEligibleSourceFilter } from "@/lib/usage/sources";
import { getShanghaiDateKey, startOfShanghaiDay } from "./date";
import {
  resolveAffectedSnapshotPeriods,
  resolveStaleSnapshotGeneratedAt,
} from "./snapshot";

type LeaderboardAggregateWriteClient = {
  usageBucket: Pick<typeof prisma.usageBucket, "findMany">;
  usageSession: Pick<typeof prisma.usageSession, "findMany">;
  leaderboardUserDay: Pick<
    typeof prisma.leaderboardUserDay,
    "upsert" | "deleteMany"
  >;
  leaderboardSnapshot: Pick<
    typeof prisma.leaderboardSnapshot,
    "updateMany" | "deleteMany"
  >;
};

type LeaderboardAccumulator = {
  statDate: Date;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  activeSeconds: number;
  sessions: number;
  messages: number;
  userMessages: number;
};

function createAccumulator(statDate: Date): LeaderboardAccumulator {
  return {
    statDate,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0,
    activeSeconds: 0,
    sessions: 0,
    messages: 0,
    userMessages: 0,
  };
}

function ensureAccumulator(
  rows: Map<string, LeaderboardAccumulator>,
  statDate: Date,
) {
  const key = getShanghaiDateKey(statDate);
  const existing = rows.get(key);

  if (existing) {
    return existing;
  }

  const next = createAccumulator(startOfShanghaiDay(statDate));
  rows.set(key, next);

  return next;
}

function normalizeDate(value: Date | string) {
  return startOfShanghaiDay(value instanceof Date ? value : new Date(value));
}

export function collectAffectedLeaderboardDates(input: {
  bucketStarts?: Array<Date | string>;
  sessionStarts?: Array<Date | string>;
  existingSessionStarts?: Array<Date | string>;
}) {
  const rows = [
    ...(input.bucketStarts ?? []),
    ...(input.sessionStarts ?? []),
    ...(input.existingSessionStarts ?? []),
  ].map(normalizeDate);

  return Array.from(
    new Map(rows.map((value) => [value.toISOString(), value])).values(),
  ).sort((left, right) => left.getTime() - right.getTime());
}

export async function findExistingSessionStartDates(
  db: Pick<LeaderboardAggregateWriteClient, "usageSession">,
  input: {
    userId: string;
    deviceId: string;
    sessions: Array<{
      source: string;
      sessionHash: string;
    }>;
  },
) {
  if (input.sessions.length === 0) {
    return [];
  }

  const existing = await db.usageSession.findMany({
    where: {
      userId: input.userId,
      deviceId: input.deviceId,
      OR: input.sessions.map((session) => ({
        source: session.source,
        sessionHash: session.sessionHash,
      })),
    },
    select: {
      firstMessageAt: true,
    },
  });

  return existing.map((row) => row.firstMessageAt);
}

/**
 * Age every global snapshot, as `invalidateLeaderboardSnapshots` ages the
 * periods a usage change touches.
 *
 * For a profile visibility change, which affects every board. Reads re-check
 * visibility (`hydrateEntries`), so a profile turning private leaves every
 * board at once; ageing lets one turning public join within the snapshot's
 * minimum lifetime. Deleting the snapshots instead let one account force a
 * full rebuild of every board on each view just by toggling its visibility.
 */
export async function ageAllLeaderboardSnapshots(
  db: Pick<LeaderboardAggregateWriteClient, "leaderboardSnapshot"> = prisma,
  now = new Date(),
) {
  const staleGeneratedAt = resolveStaleSnapshotGeneratedAt(now);

  await db.leaderboardSnapshot.updateMany({
    where: { generatedAt: { gt: staleGeneratedAt } },
    data: { generatedAt: staleGeneratedAt },
  });
}

/**
 * Age the global snapshots that the changed days can affect.
 *
 * See `resolveStaleSnapshotGeneratedAt` for why this ages rather than deletes:
 * the snapshot stays serveable for a short floor so a burst of ingests cannot
 * force a full rebuild per request. `ageAllLeaderboardSnapshots` does the
 * same for every period.
 */
export async function invalidateLeaderboardSnapshots(
  db: Pick<LeaderboardAggregateWriteClient, "leaderboardSnapshot"> = prisma,
  input: { dates: Date[]; now?: Date },
) {
  const now = input.now ?? new Date();
  const periods = resolveAffectedSnapshotPeriods(input.dates, now);

  if (periods.length === 0) {
    return;
  }

  const staleGeneratedAt = resolveStaleSnapshotGeneratedAt(now);

  await db.leaderboardSnapshot.updateMany({
    where: {
      period: { in: periods },
      // Only pull a snapshot forward to the stale mark, never push an
      // already-expired one back into the fresh window.
      generatedAt: { gt: staleGeneratedAt },
    },
    data: { generatedAt: staleGeneratedAt },
  });
}

export async function recomputeLeaderboardUserDays(
  db: LeaderboardAggregateWriteClient,
  input: {
    userId: string;
    dates: Date[];
  },
) {
  if (input.dates.length === 0) {
    return;
  }

  const sortedDates = input.dates
    .map((value) => startOfShanghaiDay(value))
    .sort((left, right) => left.getTime() - right.getTime());
  const dateRanges: Array<{ gte: Date; lt: Date }> = [];
  for (const statDate of sortedDates) {
    const end = new Date(statDate.getTime());
    end.setUTCDate(end.getUTCDate() + 1);
    const previous = dateRanges.at(-1);

    // 合并相邻日期，避免相隔很远的变更读取中间所有历史记录。
    if (previous && statDate.getTime() <= previous.lt.getTime()) {
      if (end.getTime() > previous.lt.getTime()) previous.lt = end;
    } else {
      dateRanges.push({ gte: statDate, lt: end });
    }
  }

  const eligibleSources = getLeaderboardEligibleSourceFilter();

  const [buckets, sessions] = await Promise.all([
    db.usageBucket.findMany({
      where: {
        userId: input.userId,
        source: eligibleSources,
        ...(dateRanges.length === 1
          ? { bucketStart: dateRanges[0] }
          : {
              OR: dateRanges.map((range) => ({ bucketStart: range })),
            }),
      },
      select: {
        bucketStart: true,
        inputTokens: true,
        outputTokens: true,
        reasoningTokens: true,
        cachedTokens: true,
        cacheCreationTokens: true,
        totalTokens: true,
      },
    }),
    db.usageSession.findMany({
      where: {
        userId: input.userId,
        source: eligibleSources,
        ...(dateRanges.length === 1
          ? { firstMessageAt: dateRanges[0] }
          : {
              OR: dateRanges.map((range) => ({ firstMessageAt: range })),
            }),
      },
      select: {
        firstMessageAt: true,
        activeSeconds: true,
        messageCount: true,
        userMessageCount: true,
      },
    }),
  ]);

  const rows = new Map<string, LeaderboardAccumulator>();

  for (const bucket of buckets) {
    const row = ensureAccumulator(rows, bucket.bucketStart);
    row.inputTokens += tokenCountToNumber(bucket.inputTokens);
    row.outputTokens += tokenCountToNumber(bucket.outputTokens);
    row.reasoningTokens += tokenCountToNumber(bucket.reasoningTokens);
    row.cachedTokens += tokenCountToNumber(bucket.cachedTokens);
    row.cacheCreationTokens += tokenCountToNumber(bucket.cacheCreationTokens);
    row.totalTokens += tokenCountToNumber(bucket.totalTokens);
  }

  for (const session of sessions) {
    const row = ensureAccumulator(rows, session.firstMessageAt);
    row.activeSeconds += session.activeSeconds;
    row.sessions += 1;
    row.messages += session.messageCount;
    row.userMessages += session.userMessageCount;
  }

  await Promise.all(
    sortedDates.map(async (statDate) => {
      const key = getShanghaiDateKey(statDate);
      const row = rows.get(key);

      if (!row) {
        await db.leaderboardUserDay.deleteMany({
          where: {
            userId: input.userId,
            statDate,
          },
        });
        return;
      }

      await db.leaderboardUserDay.upsert({
        where: {
          userId_statDate: {
            userId: input.userId,
            statDate,
          },
        },
        update: {
          inputTokens: tokenCountToBigInt(row.inputTokens),
          outputTokens: tokenCountToBigInt(row.outputTokens),
          reasoningTokens: tokenCountToBigInt(row.reasoningTokens),
          cachedTokens: tokenCountToBigInt(row.cachedTokens),
          cacheCreationTokens: tokenCountToBigInt(row.cacheCreationTokens),
          totalTokens: tokenCountToBigInt(row.totalTokens),
          activeSeconds: countToPgInteger(row.activeSeconds),
          sessions: countToPgInteger(row.sessions),
          messages: countToPgInteger(row.messages),
          userMessages: countToPgInteger(row.userMessages),
        },
        create: {
          userId: input.userId,
          statDate,
          inputTokens: tokenCountToBigInt(row.inputTokens),
          outputTokens: tokenCountToBigInt(row.outputTokens),
          reasoningTokens: tokenCountToBigInt(row.reasoningTokens),
          cachedTokens: tokenCountToBigInt(row.cachedTokens),
          cacheCreationTokens: tokenCountToBigInt(row.cacheCreationTokens),
          totalTokens: tokenCountToBigInt(row.totalTokens),
          activeSeconds: countToPgInteger(row.activeSeconds),
          sessions: countToPgInteger(row.sessions),
          messages: countToPgInteger(row.messages),
          userMessages: countToPgInteger(row.userMessages),
        },
      });
    }),
  );
}
