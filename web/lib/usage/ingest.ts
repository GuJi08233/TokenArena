import { randomUUID } from "node:crypto";
import {
  collectAffectedLeaderboardDates,
  findExistingSessionStartDates,
  invalidateLeaderboardSnapshots,
  recomputeLeaderboardUserDays,
} from "@/lib/leaderboard/aggregates";
import { enqueueModerationJobs } from "@/lib/moderation/enqueue";
import { getPricingCatalog } from "@/lib/pricing/catalog";
import {
  estimateCostUsd,
  resolveOfficialPricingMatch,
} from "@/lib/pricing/resolve";
import { prisma } from "@/lib/prisma";
import { toUtcTimestampLiteral } from "@/lib/sql-timestamp";
import { tokenCountToBigInt } from "@/lib/token-counts";
import { Prisma } from "../../generated/prisma/client";
import {
  INGEST_BASE_SESSION_MESSAGE_ALLOWANCE,
  INGEST_MAX_MESSAGES_PER_SECOND,
  INGEST_MAX_SESSION_ACTIVE_SECONDS,
  INGEST_MAX_SESSION_DURATION_SECONDS,
  INGEST_MAX_SESSION_MESSAGE_COUNT,
  INGEST_MAX_SESSION_TOKEN_COUNT,
  type ingestRequestSchema,
} from "./contracts";
import { isLeaderboardEligibleSource, isTokenOnlyUsageSource } from "./sources";
import { withUsageWrite } from "./write-transaction";

export const MAX_DEVICES_PER_USER = 50;
export const USAGE_API_KEY_LAST_USED_THROTTLE_MS = 5 * 60 * 1000;

export class UsageDeviceLimitError extends Error {
  readonly limit: number;

  constructor(limit = MAX_DEVICES_PER_USER) {
    super(`A maximum of ${limit} devices is allowed per account.`);
    this.name = "UsageDeviceLimitError";
    this.limit = limit;
  }
}

type IngestPayload = ReturnType<typeof ingestRequestSchema.parse>;
type UsageWriteClient = Pick<
  typeof prisma,
  | "$executeRaw"
  | "device"
  | "usageApiKey"
  | "usageBucket"
  | "usageSession"
  | "leaderboardUserDay"
  | "leaderboardSnapshot"
>;

type UpsertDeviceInput = {
  userId: string;
  apiKeyId?: string | null;
  device: IngestPayload["device"];
  seenAt: Date;
};

type IngestUsagePayloadInput = {
  userId: string;
  apiKeyId?: string | null;
  payload: IngestPayload;
};

type DeleteUsageDeviceSnapshotInput = {
  userId: string;
  deviceId: string;
};

type NormalizedSessionUsage = {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  primaryModel: string;
  estimatedCostUsd: number | null;
};

/**
 * Keep the last write for each conflict target.
 *
 * Row-at-a-time upserts let a later duplicate overwrite an earlier one. A single
 * `ON CONFLICT` statement cannot touch the same row twice, so the same
 * last-one-wins collapse has to happen before the statement is built.
 */
function dedupeByConflictKey<T>(items: T[], key: (item: T) => string): T[] {
  const byKey = new Map<string, T>();

  for (const item of items) {
    byKey.set(key(item), item);
  }

  return Array.from(byKey.values());
}

function buildUsageSessionWriteInput(input: NormalizedSessionUsage) {
  const inputTokens = tokenCountToBigInt(input.inputTokens);
  const outputTokens = tokenCountToBigInt(input.outputTokens);
  const reasoningTokens = tokenCountToBigInt(input.reasoningTokens);
  const cachedTokens = tokenCountToBigInt(input.cachedTokens);
  const cacheCreationTokens = tokenCountToBigInt(input.cacheCreationTokens);

  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cachedTokens,
    cacheCreationTokens,
    totalTokens:
      inputTokens +
      outputTokens +
      reasoningTokens +
      cachedTokens +
      cacheCreationTokens,
    primaryModel: input.primaryModel,
    estimatedCostUsd: input.estimatedCostUsd,
  };
}

function buildUsageBucketWriteInput(bucket: IngestPayload["buckets"][number]) {
  return {
    projectLabel: bucket.projectLabel,
    inputTokens: tokenCountToBigInt(bucket.inputTokens),
    outputTokens: tokenCountToBigInt(bucket.outputTokens),
    reasoningTokens: tokenCountToBigInt(bucket.reasoningTokens),
    cachedTokens: tokenCountToBigInt(bucket.cachedTokens),
    cacheCreationTokens: tokenCountToBigInt(bucket.cacheCreationTokens),
    totalTokens:
      tokenCountToBigInt(bucket.inputTokens) +
      tokenCountToBigInt(bucket.outputTokens) +
      tokenCountToBigInt(bucket.reasoningTokens) +
      tokenCountToBigInt(bucket.cachedTokens) +
      tokenCountToBigInt(bucket.cacheCreationTokens),
  };
}

function clampSessionTokenCount(value: number) {
  return Math.min(Math.max(0, value), INGEST_MAX_SESSION_TOKEN_COUNT);
}

function normalizeSessionUsage(
  session: IngestPayload["sessions"][number],
  catalog: Awaited<ReturnType<typeof getPricingCatalog>>,
): NormalizedSessionUsage | null {
  const modelUsages = session.modelUsages?.length
    ? session.modelUsages
    : undefined;

  if (modelUsages) {
    const mergedByModel = new Map<
      string,
      {
        model: string;
        inputTokens: number;
        outputTokens: number;
        reasoningTokens: number;
        cachedTokens: number;
        cacheCreationTokens: number;
      }
    >();

    for (const modelUsage of modelUsages) {
      const model = modelUsage.model.trim() || "unknown";
      const existing = mergedByModel.get(model);
      if (existing) {
        existing.inputTokens = clampSessionTokenCount(
          existing.inputTokens + modelUsage.inputTokens,
        );
        existing.outputTokens = clampSessionTokenCount(
          existing.outputTokens + modelUsage.outputTokens,
        );
        existing.reasoningTokens = clampSessionTokenCount(
          existing.reasoningTokens + modelUsage.reasoningTokens,
        );
        existing.cachedTokens = clampSessionTokenCount(
          existing.cachedTokens + modelUsage.cachedTokens,
        );
        existing.cacheCreationTokens = clampSessionTokenCount(
          existing.cacheCreationTokens + (modelUsage.cacheCreationTokens ?? 0),
        );
      } else {
        mergedByModel.set(model, {
          model,
          inputTokens: clampSessionTokenCount(modelUsage.inputTokens),
          outputTokens: clampSessionTokenCount(modelUsage.outputTokens),
          reasoningTokens: clampSessionTokenCount(modelUsage.reasoningTokens),
          cachedTokens: clampSessionTokenCount(modelUsage.cachedTokens),
          cacheCreationTokens: clampSessionTokenCount(
            modelUsage.cacheCreationTokens ?? 0,
          ),
        });
      }
    }

    let inputTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let cachedTokens = 0;
    let cacheCreationTokens = 0;
    let estimatedCostUsd = 0;
    let hasNonZeroModel = false;
    let hasUnpricedNonZeroModel = false;
    let highestTokenModel = "";
    let highestModelTokens = -1;

    for (const modelUsage of mergedByModel.values()) {
      inputTokens = clampSessionTokenCount(
        inputTokens + modelUsage.inputTokens,
      );
      outputTokens = clampSessionTokenCount(
        outputTokens + modelUsage.outputTokens,
      );
      reasoningTokens = clampSessionTokenCount(
        reasoningTokens + modelUsage.reasoningTokens,
      );
      cachedTokens = clampSessionTokenCount(
        cachedTokens + modelUsage.cachedTokens,
      );
      cacheCreationTokens = clampSessionTokenCount(
        cacheCreationTokens + modelUsage.cacheCreationTokens,
      );

      const modelTotalTokens =
        modelUsage.inputTokens +
        modelUsage.outputTokens +
        modelUsage.reasoningTokens +
        modelUsage.cachedTokens +
        modelUsage.cacheCreationTokens;

      if (modelTotalTokens > highestModelTokens) {
        highestModelTokens = modelTotalTokens;
        highestTokenModel = modelUsage.model;
      }

      if (modelTotalTokens <= 0) {
        continue;
      }

      hasNonZeroModel = true;
      const match = resolveOfficialPricingMatch(catalog, modelUsage.model);
      const estimate = estimateCostUsd(
        {
          inputTokens: modelUsage.inputTokens,
          outputTokens: modelUsage.outputTokens,
          reasoningTokens: modelUsage.reasoningTokens,
          cachedTokens: modelUsage.cachedTokens,
          cacheCreationTokens: modelUsage.cacheCreationTokens,
        },
        match?.cost,
      );

      if (estimate) {
        estimatedCostUsd += estimate.totalUsd;
      } else {
        hasUnpricedNonZeroModel = true;
      }
    }

    const totalTokens =
      inputTokens +
      outputTokens +
      reasoningTokens +
      cachedTokens +
      cacheCreationTokens;
    const explicitPrimaryModel = session.primaryModel?.trim();

    return {
      inputTokens,
      outputTokens,
      reasoningTokens,
      cachedTokens,
      cacheCreationTokens,
      totalTokens,
      primaryModel: explicitPrimaryModel || highestTokenModel,
      estimatedCostUsd:
        hasNonZeroModel && !hasUnpricedNonZeroModel ? estimatedCostUsd : null,
    };
  }

  const hasExplicitComponentUsage =
    session.inputTokens !== undefined ||
    session.outputTokens !== undefined ||
    session.reasoningTokens !== undefined ||
    session.cachedTokens !== undefined ||
    session.cacheCreationTokens !== undefined;

  if (!hasExplicitComponentUsage) {
    return null;
  }

  const inputTokens = clampSessionTokenCount(session.inputTokens ?? 0);
  const outputTokens = clampSessionTokenCount(session.outputTokens ?? 0);
  const reasoningTokens = clampSessionTokenCount(session.reasoningTokens ?? 0);
  const cachedTokens = clampSessionTokenCount(session.cachedTokens ?? 0);
  const cacheCreationTokens = clampSessionTokenCount(
    session.cacheCreationTokens ?? 0,
  );
  // Never trust client-reported session.totalTokens: derive from components.
  const totalTokens =
    inputTokens +
    outputTokens +
    reasoningTokens +
    cachedTokens +
    cacheCreationTokens;
  const primaryModel = session.primaryModel?.trim() ?? "";
  const match =
    primaryModel && totalTokens > 0
      ? resolveOfficialPricingMatch(catalog, primaryModel)
      : null;
  const estimate = estimateCostUsd(
    {
      inputTokens,
      outputTokens,
      reasoningTokens,
      cachedTokens,
      cacheCreationTokens,
    },
    match?.cost,
  );

  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cachedTokens,
    cacheCreationTokens,
    totalTokens,
    primaryModel,
    estimatedCostUsd: estimate?.totalUsd ?? null,
  };
}

/**
 * Hold a session's reported times and message counts to what its own
 * timestamps allow.
 *
 * The CLI derives `durationSeconds` from the first and last message and caps
 * `activeSeconds` at it. Applying the same rule here keeps a hand-written
 * upload from claiming more time or messages than the session spans.
 */
function normalizeSessionTiming(session: IngestPayload["sessions"][number]) {
  const spanSeconds = Math.max(
    0,
    Math.ceil(
      (Date.parse(session.lastMessageAt) - Date.parse(session.firstMessageAt)) /
        1000,
    ),
  );
  const durationSeconds = Math.min(
    session.durationSeconds,
    spanSeconds,
    INGEST_MAX_SESSION_DURATION_SECONDS,
  );
  const maxMessageCount = Math.min(
    INGEST_MAX_SESSION_MESSAGE_COUNT,
    INGEST_BASE_SESSION_MESSAGE_ALLOWANCE +
      durationSeconds * INGEST_MAX_MESSAGES_PER_SECOND,
  );
  const messageCount = Math.min(session.messageCount, maxMessageCount);

  return {
    durationSeconds,
    activeSeconds: Math.min(
      session.activeSeconds,
      durationSeconds,
      INGEST_MAX_SESSION_ACTIVE_SECONDS,
    ),
    messageCount,
    userMessageCount: Math.min(session.userMessageCount, messageCount),
  };
}

async function upsertDevice(db: UsageWriteClient, input: UpsertDeviceInput) {
  const existing = await db.device.findUnique({
    where: {
      userId_deviceId: {
        userId: input.userId,
        deviceId: input.device.deviceId,
      },
    },
    select: { hostname: true },
  });

  if (!existing) {
    const deviceCount = await db.device.count({
      where: { userId: input.userId },
    });
    if (deviceCount >= MAX_DEVICES_PER_USER) {
      throw new UsageDeviceLimitError(MAX_DEVICES_PER_USER);
    }
  }

  await db.device.upsert({
    where: {
      userId_deviceId: {
        userId: input.userId,
        deviceId: input.device.deviceId,
      },
    },
    update: {
      hostname: input.device.hostname,
      lastSeenAt: input.seenAt,
      lastApiKeyId: input.apiKeyId ?? undefined,
    },
    create: {
      userId: input.userId,
      deviceId: input.device.deviceId,
      hostname: input.device.hostname,
      lastSeenAt: input.seenAt,
      lastApiKeyId: input.apiKeyId ?? undefined,
    },
  });
  return (
    existing !== null &&
    existing.hostname.trim().toLowerCase() !==
      input.device.hostname.trim().toLowerCase()
  );
}

function bucketKey(bucket: {
  source: string;
  model: string;
  projectKey: string;
  bucketStart: Date | string;
}) {
  return JSON.stringify([
    bucket.source,
    bucket.model,
    bucket.projectKey,
    new Date(bucket.bucketStart).getTime(),
  ]);
}

/**
 * Write every bucket in the payload with one `INSERT ... ON CONFLICT`.
 *
 * Prisma serializes interactive-transaction queries onto a single connection,
 * so a per-row upsert cost one round trip each — a full batch spent hundreds of
 * them inside the transaction timeout.
 */
async function upsertBuckets(
  db: UsageWriteClient,
  input: IngestUsagePayloadInput,
) {
  const buckets = dedupeByConflictKey(input.payload.buckets, bucketKey);

  if (buckets.length === 0) {
    return [];
  }

  // 在用户锁内按最终冲突键批读旧值。上报总量、标签和同步时间不属于审核证据。
  const eligible = buckets.filter((b) => isLeaderboardEligibleSource(b.source));
  const previous = eligible.length
    ? await db.usageBucket.findMany({
        where: {
          userId: input.userId,
          deviceId: input.payload.device.deviceId,
          OR: eligible.map(({ source, model, projectKey, bucketStart }) => ({
            source,
            model,
            projectKey,
            bucketStart: new Date(bucketStart),
          })),
        },
        select: {
          source: true,
          model: true,
          projectKey: true,
          bucketStart: true,
          inputTokens: true,
          outputTokens: true,
          reasoningTokens: true,
          cachedTokens: true,
          cacheCreationTokens: true,
          totalTokens: true,
        },
      })
    : [];
  const prior = new Map(previous.map((row) => [bucketKey(row), row]));
  const evidence = eligible.map((bucket) => {
    const old = prior.get(bucketKey(bucket));
    const next = buildUsageBucketWriteInput(bucket);
    const changed = old
      ? old.totalTokens !== next.totalTokens ||
        old.inputTokens !== next.inputTokens ||
        old.outputTokens !== next.outputTokens ||
        old.reasoningTokens !== next.reasoningTokens ||
        old.cachedTokens !== next.cachedTokens ||
        old.cacheCreationTokens !== next.cacheCreationTokens
      : next.totalTokens > 0;
    return { source: bucket.source, bucketStart: bucket.bucketStart, changed };
  });
  const nowLiteral = toUtcTimestampLiteral(new Date());
  const apiKeyId = input.apiKeyId ?? null;
  const rows = buckets.map((bucket) => {
    const write = buildUsageBucketWriteInput(bucket);

    return Prisma.sql`(
      ${randomUUID()}::text,
      ${bucket.source}::text,
      ${bucket.model}::text,
      ${bucket.projectKey}::text,
      ${write.projectLabel}::text,
      ${toUtcTimestampLiteral(bucket.bucketStart)}::timestamp(3),
      ${write.inputTokens}::bigint,
      ${write.outputTokens}::bigint,
      ${write.reasoningTokens}::bigint,
      ${write.cachedTokens}::bigint,
      ${write.cacheCreationTokens}::bigint,
      ${write.totalTokens}::bigint
    )`;
  });

  await db.$executeRaw(Prisma.sql`
    INSERT INTO "UsageBucket" (
      "id", "userId", "apiKeyId", "deviceId", "source", "model", "projectKey",
      "projectLabel", "bucketStart", "inputTokens", "outputTokens",
      "reasoningTokens", "cachedTokens", "cacheCreationTokens", "totalTokens",
      "createdAt", "updatedAt"
    )
    SELECT
      v."id",
      ${input.userId}::text,
      ${apiKeyId}::text,
      ${input.payload.device.deviceId}::text,
      v."source", v."model", v."projectKey", v."projectLabel", v."bucketStart",
      v."inputTokens", v."outputTokens", v."reasoningTokens", v."cachedTokens",
      v."cacheCreationTokens", v."totalTokens",
      ${nowLiteral}::timestamp(3), ${nowLiteral}::timestamp(3)
    FROM (VALUES ${Prisma.join(rows)}) AS v(
      "id", "source", "model", "projectKey", "projectLabel", "bucketStart",
      "inputTokens", "outputTokens", "reasoningTokens", "cachedTokens",
      "cacheCreationTokens", "totalTokens"
    )
    ON CONFLICT ("userId", "deviceId", "source", "model", "projectKey", "bucketStart")
    DO UPDATE SET
      -- Matches the previous \`apiKeyId: input.apiKeyId ?? undefined\`, which
      -- left the stored key untouched when the request carried none.
      "apiKeyId" = COALESCE(EXCLUDED."apiKeyId", "UsageBucket"."apiKeyId"),
      "projectLabel" = EXCLUDED."projectLabel",
      "inputTokens" = EXCLUDED."inputTokens",
      "outputTokens" = EXCLUDED."outputTokens",
      "reasoningTokens" = EXCLUDED."reasoningTokens",
      "cachedTokens" = EXCLUDED."cachedTokens",
      "cacheCreationTokens" = EXCLUDED."cacheCreationTokens",
      "totalTokens" = EXCLUDED."totalTokens",
      "updatedAt" = EXCLUDED."updatedAt"
  `);
  return evidence;
}

const EMPTY_SESSION_USAGE = {
  inputTokens: tokenCountToBigInt(0),
  outputTokens: tokenCountToBigInt(0),
  reasoningTokens: tokenCountToBigInt(0),
  cachedTokens: tokenCountToBigInt(0),
  cacheCreationTokens: tokenCountToBigInt(0),
  totalTokens: tokenCountToBigInt(0),
  primaryModel: "",
  estimatedCostUsd: null,
} as const;

/**
 * Write one group of sessions with a single `INSERT ... ON CONFLICT`.
 *
 * `withUsage` selects the update shape. A session that carries no usage must
 * refresh only its metadata and leave the stored token counts alone — the
 * per-row upsert expressed that by omitting the fields, which a statement
 * shared with usage-carrying rows cannot do.
 */
async function upsertSessionGroup(
  db: UsageWriteClient,
  input: IngestUsagePayloadInput,
  sessions: Array<{
    session: IngestPayload["sessions"][number];
    usage: ReturnType<typeof buildUsageSessionWriteInput> | null;
  }>,
  withUsage: boolean,
) {
  if (sessions.length === 0) {
    return;
  }

  const nowLiteral = toUtcTimestampLiteral(new Date());
  const apiKeyId = input.apiKeyId ?? null;
  const rows = sessions.map(({ session, usage }) => {
    const write = usage ?? EMPTY_SESSION_USAGE;
    const timing = normalizeSessionTiming(session);

    return Prisma.sql`(
      ${randomUUID()}::text,
      ${session.source}::text,
      ${session.projectKey}::text,
      ${session.projectLabel}::text,
      ${session.sessionHash}::text,
      ${toUtcTimestampLiteral(session.firstMessageAt)}::timestamp(3),
      ${toUtcTimestampLiteral(session.lastMessageAt)}::timestamp(3),
      ${timing.durationSeconds}::integer,
      ${timing.activeSeconds}::integer,
      ${timing.messageCount}::integer,
      ${timing.userMessageCount}::integer,
      ${write.inputTokens}::bigint,
      ${write.outputTokens}::bigint,
      ${write.reasoningTokens}::bigint,
      ${write.cachedTokens}::bigint,
      ${write.cacheCreationTokens}::bigint,
      ${write.totalTokens}::bigint,
      ${write.primaryModel}::text,
      ${write.estimatedCostUsd}::double precision
    )`;
  });

  const usageUpdates = withUsage
    ? Prisma.sql`,
      "inputTokens" = EXCLUDED."inputTokens",
      "outputTokens" = EXCLUDED."outputTokens",
      "reasoningTokens" = EXCLUDED."reasoningTokens",
      "cachedTokens" = EXCLUDED."cachedTokens",
      "cacheCreationTokens" = EXCLUDED."cacheCreationTokens",
      "totalTokens" = EXCLUDED."totalTokens",
      "primaryModel" = EXCLUDED."primaryModel",
      "estimatedCostUsd" = EXCLUDED."estimatedCostUsd"`
    : Prisma.empty;

  await db.$executeRaw(Prisma.sql`
    INSERT INTO "UsageSession" (
      "id", "userId", "apiKeyId", "deviceId", "source", "projectKey",
      "projectLabel", "sessionHash", "firstMessageAt", "lastMessageAt",
      "durationSeconds", "activeSeconds", "messageCount", "userMessageCount",
      "inputTokens", "outputTokens", "reasoningTokens", "cachedTokens",
      "cacheCreationTokens", "totalTokens", "primaryModel", "estimatedCostUsd",
      "createdAt", "updatedAt"
    )
    SELECT
      v."id",
      ${input.userId}::text,
      ${apiKeyId}::text,
      ${input.payload.device.deviceId}::text,
      v."source", v."projectKey", v."projectLabel", v."sessionHash",
      v."firstMessageAt", v."lastMessageAt", v."durationSeconds",
      v."activeSeconds", v."messageCount", v."userMessageCount",
      v."inputTokens", v."outputTokens", v."reasoningTokens", v."cachedTokens",
      v."cacheCreationTokens", v."totalTokens", v."primaryModel",
      v."estimatedCostUsd",
      ${nowLiteral}::timestamp(3), ${nowLiteral}::timestamp(3)
    FROM (VALUES ${Prisma.join(rows)}) AS v(
      "id", "source", "projectKey", "projectLabel", "sessionHash",
      "firstMessageAt", "lastMessageAt", "durationSeconds", "activeSeconds",
      "messageCount", "userMessageCount", "inputTokens", "outputTokens",
      "reasoningTokens", "cachedTokens", "cacheCreationTokens", "totalTokens",
      "primaryModel", "estimatedCostUsd"
    )
    ON CONFLICT ("userId", "deviceId", "source", "sessionHash")
    DO UPDATE SET
      "apiKeyId" = COALESCE(EXCLUDED."apiKeyId", "UsageSession"."apiKeyId"),
      "projectKey" = EXCLUDED."projectKey",
      "projectLabel" = EXCLUDED."projectLabel",
      "firstMessageAt" = EXCLUDED."firstMessageAt",
      "lastMessageAt" = EXCLUDED."lastMessageAt",
      "durationSeconds" = EXCLUDED."durationSeconds",
      "activeSeconds" = EXCLUDED."activeSeconds",
      "messageCount" = EXCLUDED."messageCount",
      "userMessageCount" = EXCLUDED."userMessageCount",
      "updatedAt" = EXCLUDED."updatedAt"${usageUpdates}
  `);
}

async function upsertSessions(
  db: UsageWriteClient,
  input: IngestUsagePayloadInput,
  inputSessions: IngestPayload["sessions"],
  catalog: Awaited<ReturnType<typeof getPricingCatalog>>,
  existing: Awaited<ReturnType<typeof findExistingSessionStartDates>>,
) {
  const byKey = new Map<
    string,
    {
      session: IngestPayload["sessions"][number];
      usage: ReturnType<typeof buildUsageSessionWriteInput> | null;
    }
  >();

  for (const session of inputSessions) {
    const key = JSON.stringify([session.source, session.sessionHash]);
    const normalizedUsage = normalizeSessionUsage(session, catalog);
    const usage =
      normalizedUsage == null
        ? null
        : buildUsageSessionWriteInput(normalizedUsage);

    // 逐行 upsert 总是更新元数据；无 usage 的行不会覆盖先前的 token 字段。
    byKey.set(key, {
      session,
      usage: usage ?? byKey.get(key)?.usage ?? null,
    });
  }

  const sessions = Array.from(byKey.values());

  await upsertSessionGroup(
    db,
    input,
    sessions.filter((row) => row.usage !== null),
    true,
  );
  await upsertSessionGroup(
    db,
    input,
    sessions.filter((row) => row.usage === null),
    false,
  );
  const prior = new Map(
    existing.map((s) => [JSON.stringify([s.source, s.sessionHash]), s]),
  );
  const windows = [];
  for (const [key, { session, usage }] of byKey) {
    if (!isLeaderboardEligibleSource(session.source)) continue;
    const old = prior.get(key);
    const timing = normalizeSessionTiming(session);
    const changed =
      !old ||
      old.firstMessageAt.getTime() !== Date.parse(session.firstMessageAt) ||
      old.lastMessageAt.getTime() !== Date.parse(session.lastMessageAt) ||
      old.activeSeconds !== timing.activeSeconds ||
      old.messageCount !== timing.messageCount ||
      (usage !== null &&
        (old.totalTokens !== usage.totalTokens ||
          old.outputTokens + old.reasoningTokens !==
            usage.outputTokens + usage.reasoningTokens));
    if (changed && old) windows.push(old);
    windows.push({ ...session, changed });
  }
  return windows;
}

/**
 * Delete one device's usage and refresh the leaderboard days it touched.
 *
 * Collects dates across ALL sources owned by the device before deleting so
 * historical stale `leaderboard_user_day` rows (e.g. from newly excluded
 * sources) self-heal on device deletion.
 *
 * Achievements are not resynchronized here. The caller schedules that after
 * responding, so an award pass that times out cannot report a committed delete
 * as failed.
 */
export async function deleteUsageDeviceSnapshot(
  input: DeleteUsageDeviceSnapshotInput,
) {
  const result = await withUsageWrite(input.userId, async (tx) => {
    const [existingBuckets, existingSessions] = await Promise.all([
      tx.usageBucket.findMany({
        where: {
          userId: input.userId,
          deviceId: input.deviceId,
        },
        select: {
          source: true,
          bucketStart: true,
        },
      }),
      tx.usageSession.findMany({
        where: {
          userId: input.userId,
          deviceId: input.deviceId,
        },
        select: {
          source: true,
          firstMessageAt: true,
          lastMessageAt: true,
        },
      }),
    ]);

    const affectedDates = collectAffectedLeaderboardDates({
      bucketStarts: existingBuckets.map((bucket) => bucket.bucketStart),
      sessionStarts: existingSessions.map((session) => session.firstMessageAt),
    });

    const [deletedBuckets, deletedSessions] = await Promise.all([
      tx.usageBucket.deleteMany({
        where: {
          userId: input.userId,
          deviceId: input.deviceId,
        },
      }),
      tx.usageSession.deleteMany({
        where: {
          userId: input.userId,
          deviceId: input.deviceId,
        },
      }),
    ]);

    if (affectedDates.length > 0) {
      await recomputeLeaderboardUserDays(tx, {
        userId: input.userId,
        dates: affectedDates,
      });
      await enqueueModerationJobs(
        tx,
        input.userId,
        existingBuckets,
        existingSessions,
      );
    }

    return {
      deletedBuckets: deletedBuckets.count,
      deletedSessions: deletedSessions.count,
      affectedDates,
    };
  });

  if (result.affectedDates.length > 0) {
    await invalidateLeaderboardSnapshots(prisma, {
      dates: result.affectedDates,
    });
  }

  return result;
}

/**
 * Write one ingest batch and the leaderboard days it touched.
 *
 * Achievements are not synchronized here, even when the payload asks for it:
 * the route schedules that after responding. Awaiting the award pass used to
 * turn a timeout there into a 500 for an upload that had already committed,
 * and the CLI then re-sent the same batch on every run.
 */
export async function ingestUsagePayload(input: IngestUsagePayloadInput) {
  const seenAt = new Date();
  const sessions = input.payload.sessions.filter(
    (session) => !isTokenOnlyUsageSource(session.source),
  );
  const catalog = sessions.length > 0 ? await getPricingCatalog() : null;

  const result = await withUsageWrite(input.userId, async (tx) => {
    const hostnameChanged = await upsertDevice(tx, {
      userId: input.userId,
      apiKeyId: input.apiKeyId,
      device: input.payload.device,
      seenAt,
    });

    if (input.apiKeyId) {
      const staleBefore = new Date(
        seenAt.getTime() - USAGE_API_KEY_LAST_USED_THROTTLE_MS,
      );
      await tx.usageApiKey.updateMany({
        where: {
          id: input.apiKeyId,
          OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: staleBefore } }],
        },
        data: { lastUsedAt: seenAt },
      });
    }

    const eligibleBuckets = input.payload.buckets.filter((bucket) =>
      isLeaderboardEligibleSource(bucket.source),
    );
    const eligibleSessions = sessions.filter((session) =>
      isLeaderboardEligibleSource(session.source),
    );

    const existingSessionStarts = await findExistingSessionStartDates(tx, {
      userId: input.userId,
      deviceId: input.payload.device.deviceId,
      sessions: eligibleSessions.map((session) => ({
        source: session.source,
        sessionHash: session.sessionHash,
      })),
    });

    const bucketEvidence = await upsertBuckets(tx, input);
    const sessionEvidence = await upsertSessions(
      tx,
      input,
      sessions,
      catalog,
      existingSessionStarts,
    );

    const affectedDates = collectAffectedLeaderboardDates({
      bucketStarts: eligibleBuckets.map((bucket) => bucket.bucketStart),
      sessionStarts: eligibleSessions.map((session) => session.firstMessageAt),
      existingSessionStarts: existingSessionStarts.map((s) => s.firstMessageAt),
    });

    if (affectedDates.length > 0) {
      await recomputeLeaderboardUserDays(tx, {
        userId: input.userId,
        dates: affectedDates,
      });
    }
    // 主机名参与跨设备判定，即使这次只上传设备元数据，也要重审该设备的历史窗口。
    const renamed = hostnameChanged
      ? await tx.$queryRaw<{ source: string; bucketStart: Date }[]>`
          SELECT DISTINCT source,
            date_trunc('day', "bucketStart" + interval '8 hours') - interval '8 hours' AS "bucketStart"
          FROM "UsageBucket"
          WHERE "userId" = ${input.userId} AND "deviceId" = ${input.payload.device.deviceId}
            AND "totalTokens" > 0`
      : [];
    if (affectedDates.length || renamed.length)
      await enqueueModerationJobs(
        tx,
        input.userId,
        [...bucketEvidence, ...renamed],
        sessionEvidence,
      );

    return {
      ok: true as const,
      bucketCount: input.payload.buckets.length,
      sessionCount: sessions.length,
      deviceId: input.payload.device.deviceId,
      affectedDates,
    };
  });

  if (result.affectedDates.length > 0) {
    await invalidateLeaderboardSnapshots(prisma, {
      dates: result.affectedDates,
    });
  }

  return result;
}
