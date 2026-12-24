import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { toUtcTimestampLiteral } from "@/lib/sql-timestamp";
import { countToPgInteger, tokenCountToBigInt } from "@/lib/token-counts";
import {
  computeMergedActiveSeconds,
  dedupeCrossDeviceBuckets,
  dedupeCrossDeviceSessions,
  MAX_DAILY_ACTIVE_SECONDS,
} from "@/lib/usage/session-metrics";
import { getLeaderboardEligibleSourceFilter } from "@/lib/usage/sources";
import {
  type LeaderboardModelDay,
  Prisma,
} from "../../generated/prisma/client";
import { getShanghaiDateKey, startOfShanghaiDay } from "./date";
import {
  getActiveLeaderboardExclusions,
  isBucketExcludedFromLeaderboard,
  isSessionExcludedFromLeaderboard,
} from "./exclusions";
import {
  resolveAffectedSnapshotPeriods,
  resolveStaleSnapshotGeneratedAt,
} from "./snapshot";

type LeaderboardAggregateWriteClient = {
  $executeRaw: typeof prisma.$executeRaw;
  usageBucket: Pick<typeof prisma.usageBucket, "findMany">;
  usageSession: Pick<typeof prisma.usageSession, "findMany">;
  leaderboardModelDay: Pick<
    typeof prisma.leaderboardModelDay,
    "deleteMany" | "createMany"
  >;
  leaderboardUserDay: Pick<typeof prisma.leaderboardUserDay, "deleteMany">;
  leaderboardExclusion?: {
    findMany?: typeof prisma.leaderboardExclusion.findMany;
  };
};

type LeaderboardAccumulator = {
  statDate: Date;
  inputTokens: bigint;
  outputTokens: bigint;
  reasoningTokens: bigint;
  cachedTokens: bigint;
  cacheCreationTokens: bigint;
  totalTokens: bigint;
  activeSeconds: number;
  sessions: number;
  messages: number;
  userMessages: number;
};

const LEADERBOARD_DAY_UPSERT_CHUNK_SIZE = 1_000;

function createAccumulator(statDate: Date): LeaderboardAccumulator {
  return {
    statDate,
    inputTokens: BigInt(0),
    outputTokens: BigInt(0),
    reasoningTokens: BigInt(0),
    cachedTokens: BigInt(0),
    cacheCreationTokens: BigInt(0),
    totalTokens: BigInt(0),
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

  return db.usageSession.findMany({
    where: {
      userId: input.userId,
      deviceId: input.deviceId,
      OR: input.sessions.map((session) => ({
        source: session.source,
        sessionHash: session.sessionHash,
      })),
    },
    select: {
      source: true,
      sessionHash: true,
      firstMessageAt: true,
      lastMessageAt: true,
      activeSeconds: true,
      messageCount: true,
      outputTokens: true,
      reasoningTokens: true,
      totalTokens: true,
    },
  });
}

/**
 * Age every global snapshot, as `invalidateLeaderboardSnapshots` ages the
 * periods a usage change touches.
 *
 * For a profile visibility change, which affects every board. Reads re-check
 * visibility (`hydrateEntries`), so a profile turning private leaves every
 * board at once; ageing lets one turning public join within the snapshot's
 * minimum lifetime. Locking candidate rows in deterministic `ORDER BY "id"`
 * order avoids `40P01` deadlocks across concurrent invalidations.
 */
export async function ageAllLeaderboardSnapshots(
  db: Pick<LeaderboardAggregateWriteClient, "$executeRaw"> = prisma,
  now = new Date(),
  immediate = false,
) {
  // 先取得版本行写锁，再让快照失效。即便尚无快照或它已过期，
  // 在途重建也必须发现这次隔离变更。常规上传和资料更新不参与。
  if (immediate) {
    await db.$executeRaw`
      INSERT INTO "leaderboard_snapshot_version" ("id", "revision") VALUES (1, 1)
      ON CONFLICT ("id") DO UPDATE SET "revision" = "leaderboard_snapshot_version"."revision" + 1
    `;
  }
  const staleLiteral = toUtcTimestampLiteral(
    immediate ? new Date(0) : resolveStaleSnapshotGeneratedAt(now),
  );
  const nowLiteral = toUtcTimestampLiteral(now);

  await db.$executeRaw(Prisma.sql`
    UPDATE "leaderboard_snapshot" AS snapshot
    SET
      "generatedAt" = ${staleLiteral}::timestamp(3),
      "updatedAt" = ${nowLiteral}::timestamp(3)
    FROM (
      SELECT "id"
      FROM "leaderboard_snapshot"
      WHERE "generatedAt" > ${staleLiteral}::timestamp(3)
      ORDER BY "id" ASC
      FOR UPDATE
    ) AS target
    WHERE snapshot."id" = target."id"
      AND snapshot."generatedAt" > ${staleLiteral}::timestamp(3)
  `);
}

/**
 * Age the global snapshots that the changed days can affect.
 *
 * See `resolveStaleSnapshotGeneratedAt` for why this ages rather than deletes:
 * the snapshot stays serveable for a short floor so a burst of ingests cannot
 * force a full rebuild per request. Candidate rows are locked in deterministic
 * `ORDER BY "id"` order to prevent `40P01` deadlocks under concurrent ingests.
 */
export async function invalidateLeaderboardSnapshots(
  db: Pick<LeaderboardAggregateWriteClient, "$executeRaw"> = prisma,
  input: { dates: Date[]; now?: Date },
) {
  const now = input.now ?? new Date();
  const periods = resolveAffectedSnapshotPeriods(input.dates, now);

  if (periods.length === 0) {
    return;
  }

  const staleLiteral = toUtcTimestampLiteral(
    resolveStaleSnapshotGeneratedAt(now),
  );
  const nowLiteral = toUtcTimestampLiteral(now);
  const periodLiterals = periods.map(
    (period) => Prisma.sql`${period}::"LeaderboardSnapshotPeriod"`,
  );

  await db.$executeRaw(Prisma.sql`
    UPDATE "leaderboard_snapshot" AS snapshot
    SET
      "generatedAt" = ${staleLiteral}::timestamp(3),
      "updatedAt" = ${nowLiteral}::timestamp(3)
    FROM (
      SELECT "id"
      FROM "leaderboard_snapshot"
      WHERE "period" IN (${Prisma.join(periodLiterals)})
        AND "generatedAt" > ${staleLiteral}::timestamp(3)
      ORDER BY "id" ASC
      FOR UPDATE
    ) AS target
    WHERE snapshot."id" = target."id"
      AND snapshot."generatedAt" > ${staleLiteral}::timestamp(3)
  `);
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

  const sortedDates = Array.from(
    new Map(
      input.dates
        .map((value) => startOfShanghaiDay(value))
        .map((statDate) => [statDate.getTime(), statDate] as const),
    ).values(),
  ).sort((left, right) => left.getTime() - right.getTime());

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

  const [rawBuckets, rawSessions, activeExclusions] = await Promise.all([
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
        deviceId: true,
        source: true,
        model: true,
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
        source: true,
        sessionHash: true,
        firstMessageAt: true,
        lastMessageAt: true,
        activeSeconds: true,
        totalTokens: true,
        messageCount: true,
        userMessageCount: true,
      },
    }),
    getActiveLeaderboardExclusions(db, [input.userId]),
  ]);

  const buckets =
    activeExclusions.length > 0
      ? rawBuckets.filter(
          (bucket) =>
            !isBucketExcludedFromLeaderboard(
              {
                userId: input.userId,
                source: bucket.source ?? "",
                bucketStart: bucket.bucketStart,
              },
              activeExclusions,
            ),
        )
      : rawBuckets;

  const sessions =
    activeExclusions.length > 0
      ? rawSessions.filter(
          (session) =>
            !isSessionExcludedFromLeaderboard(
              {
                userId: input.userId,
                source: session.source ?? "",
                firstMessageAt: session.firstMessageAt,
              },
              activeExclusions,
            ),
        )
      : rawSessions;

  const dedupedBuckets = dedupeCrossDeviceBuckets(buckets);
  const dedupedSessions = dedupeCrossDeviceSessions(sessions);
  const rows = new Map<string, LeaderboardAccumulator>();
  const sessionsByDay = new Map<string, typeof dedupedSessions>();

  const models = new Map<string, LeaderboardModelDay>();
  for (const bucket of dedupedBuckets) {
    const row = ensureAccumulator(rows, bucket.bucketStart);
    const key = JSON.stringify([row.statDate, bucket.source, bucket.model]);
    let model = models.get(key);
    if (!model) {
      model = {
        userId: input.userId,
        statDate: row.statDate,
        source: bucket.source,
        model: bucket.model,
        inputTokens: BigInt(0),
        outputTokens: BigInt(0),
        reasoningTokens: BigInt(0),
        cachedTokens: BigInt(0),
        cacheCreationTokens: BigInt(0),
        totalTokens: BigInt(0),
        normalBucketCount: 0,
      };
      models.set(key, model);
    }
    for (const field of [
      "inputTokens",
      "outputTokens",
      "reasoningTokens",
      "cachedTokens",
      "cacheCreationTokens",
      "totalTokens",
    ] as const) {
      const value = tokenCountToBigInt(bucket[field]);
      row[field] += value;
      model[field] += value;
    }
    if (
      bucket.totalTokens > 0 &&
      bucket.totalTokens < 20_000_000 &&
      bucket.outputTokens + bucket.reasoningTokens < 2_000_000
    ) {
      model.normalBucketCount++;
    }
  }

  for (const session of dedupedSessions) {
    const dayKey = getShanghaiDateKey(
      startOfShanghaiDay(session.firstMessageAt),
    );
    const row = ensureAccumulator(rows, session.firstMessageAt);
    row.sessions += 1;
    row.messages += session.messageCount;
    row.userMessages += session.userMessageCount;
    const dayList = sessionsByDay.get(dayKey);
    if (dayList) {
      dayList.push(session);
    } else {
      sessionsByDay.set(dayKey, [session]);
    }
  }

  for (const [dayKey, daySessions] of sessionsByDay) {
    const row = rows.get(dayKey);
    if (row) {
      row.activeSeconds = computeMergedActiveSeconds(
        daySessions,
        MAX_DAILY_ACTIVE_SECONDS,
      );
    }
  }

  const datesToDelete: Date[] = [];
  const rowsToUpsert: LeaderboardAccumulator[] = [];

  for (const statDate of sortedDates) {
    const key = getShanghaiDateKey(statDate);
    const row = rows.get(key);

    if (!row) {
      datesToDelete.push(statDate);
    } else {
      rowsToUpsert.push(row);
    }
  }

  if (datesToDelete.length > 0) {
    await db.leaderboardUserDay.deleteMany({
      where: {
        userId: input.userId,
        statDate: { in: datesToDelete },
      },
    });
  }

  if (rowsToUpsert.length > 0) {
    const nowLiteral = toUtcTimestampLiteral(new Date());

    for (
      let offset = 0;
      offset < rowsToUpsert.length;
      offset += LEADERBOARD_DAY_UPSERT_CHUNK_SIZE
    ) {
      const chunk = rowsToUpsert.slice(
        offset,
        offset + LEADERBOARD_DAY_UPSERT_CHUNK_SIZE,
      );
      const values = chunk.map(
        (row) => Prisma.sql`(
          ${randomUUID()}::text,
          ${toUtcTimestampLiteral(row.statDate)}::timestamp(3),
          ${tokenCountToBigInt(row.inputTokens)}::bigint,
          ${tokenCountToBigInt(row.outputTokens)}::bigint,
          ${tokenCountToBigInt(row.reasoningTokens)}::bigint,
          ${tokenCountToBigInt(row.cachedTokens)}::bigint,
          ${tokenCountToBigInt(row.cacheCreationTokens)}::bigint,
          ${tokenCountToBigInt(row.totalTokens)}::bigint,
          ${countToPgInteger(row.activeSeconds)}::integer,
          ${countToPgInteger(row.sessions)}::integer,
          ${countToPgInteger(row.messages)}::integer,
          ${countToPgInteger(row.userMessages)}::integer
        )`,
      );

      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- chunks execute sequentially on one transaction connection
      await db.$executeRaw(Prisma.sql`
        INSERT INTO "leaderboard_user_day" (
          "id", "userId", "statDate",
          "inputTokens", "outputTokens", "reasoningTokens",
          "cachedTokens", "cacheCreationTokens", "totalTokens",
          "activeSeconds", "sessions", "messages", "userMessages",
          "createdAt", "updatedAt"
        )
        SELECT
          v."id",
          ${input.userId}::text,
          v."statDate",
          v."inputTokens",
          v."outputTokens",
          v."reasoningTokens",
          v."cachedTokens",
          v."cacheCreationTokens",
          v."totalTokens",
          v."activeSeconds",
          v."sessions",
          v."messages",
          v."userMessages",
          ${nowLiteral}::timestamp(3),
          ${nowLiteral}::timestamp(3)
        FROM (VALUES ${Prisma.join(values)}) AS v(
          "id", "statDate",
          "inputTokens", "outputTokens", "reasoningTokens",
          "cachedTokens", "cacheCreationTokens", "totalTokens",
          "activeSeconds", "sessions", "messages", "userMessages"
        )
        ON CONFLICT ("userId", "statDate") DO UPDATE SET
          "inputTokens" = EXCLUDED."inputTokens",
          "outputTokens" = EXCLUDED."outputTokens",
          "reasoningTokens" = EXCLUDED."reasoningTokens",
          "cachedTokens" = EXCLUDED."cachedTokens",
          "cacheCreationTokens" = EXCLUDED."cacheCreationTokens",
          "totalTokens" = EXCLUDED."totalTokens",
          "activeSeconds" = EXCLUDED."activeSeconds",
          "sessions" = EXCLUDED."sessions",
          "messages" = EXCLUDED."messages",
          "userMessages" = EXCLUDED."userMessages",
          "updatedAt" = EXCLUDED."updatedAt"
      `);
    }

    // 整日替换，避免同一天部分模型被隔离或设备删除后残留旧费用。空日由外键级联清理。
    await db.leaderboardModelDay.deleteMany({
      where: {
        userId: input.userId,
        statDate: { in: rowsToUpsert.map((row) => row.statDate) },
      },
    });
    if (models.size > 0) {
      await db.leaderboardModelDay.createMany({ data: [...models.values()] });
    }
  }
}
