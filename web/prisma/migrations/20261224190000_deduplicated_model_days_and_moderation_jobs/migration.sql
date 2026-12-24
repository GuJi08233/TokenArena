BEGIN;

-- AlterTable
ALTER TABLE "usage_anomaly_review" ADD COLUMN     "inputHash" TEXT;

-- CreateTable
CREATE TABLE "moderation_job" (
    "userId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "statDate" TIMESTAMP(3) NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL,
    "leaseId" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "lastError" TEXT,
    "queuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "moderation_job_pkey" PRIMARY KEY ("userId","source","statDate")
);

-- CreateTable
CREATE TABLE "leaderboard_model_day" (
    "userId" TEXT NOT NULL,
    "statDate" TIMESTAMP(3) NOT NULL,
    "source" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "inputTokens" BIGINT NOT NULL,
    "outputTokens" BIGINT NOT NULL,
    "reasoningTokens" BIGINT NOT NULL,
    "cachedTokens" BIGINT NOT NULL,
    "cacheCreationTokens" BIGINT NOT NULL,
    "totalTokens" BIGINT NOT NULL,
    "normalBucketCount" INTEGER NOT NULL,

    CONSTRAINT "leaderboard_model_day_pkey" PRIMARY KEY ("userId","statDate","source","model")
);

-- CreateIndex
CREATE INDEX "moderation_job_availableAt_idx" ON "moderation_job"("availableAt");

-- CreateIndex
CREATE INDEX "leaderboard_model_day_statDate_userId_idx" ON "leaderboard_model_day"("statDate", "userId");

-- CreateIndex
CREATE INDEX "usage_anomaly_review_userId_inputHash_idx" ON "usage_anomaly_review"("userId", "inputHash");

-- AddForeignKey
ALTER TABLE "moderation_job" ADD CONSTRAINT "moderation_job_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 将已有数据按与 dedupeCrossDeviceBuckets 相同的规则回填。相同签名取单台设备上的最大项目数。
-- 部署时暂停旧版写入，避免回填期间新旧两种统计口径并存。
WITH per_device AS (
  SELECT b."userId", b."source", b."model", b."bucketStart", b."inputTokens", b."outputTokens",
         b."reasoningTokens", b."cachedTokens", b."cacheCreationTokens", b."totalTokens",
         count(*) AS copies
  FROM "UsageBucket" b
  WHERE b."source" IN (
    'claude-code', 'codex', 'crush', 'gemini-cli', 'copilot-cli', 'opencode',
    'cline', 'roo-code', 'kiro', 'qwen-code', 'kimi-code', 'dsh',
    'zcode', 'mcode', 'mimocode', 'grok-build', 'droid', 'cherry-studio',
    'openclaw', 'hermes', 'qwenpaw', 'pi-coding-agent', 'stepcode', 'oh-my-pi',
    'gsd', 'atomcode', 'letcode', 'snow', 'snow-app', 'qoder-cn',
    'raft', 'cindy', 'workbuddy', 'workbuddy-ai', 'codebuddy', 'devin',
    'alma', 'openmausbot', 'catpaw', 'liveagent', 'agy', 'claude-desktop',
    'antigravity', 'mothx'
  ) AND NOT EXISTS (
    SELECT 1 FROM "leaderboard_exclusion" e
    WHERE e.active AND e."userId" = b."userId"
      AND (e.source IS NULL OR e.source = b.source)
      AND (e."windowStart" IS NULL OR b."bucketStart" >= e."windowStart")
      AND (e."windowEnd" IS NULL OR b."bucketStart" <= e."windowEnd")
  )
  GROUP BY 1,2,3,4,5,6,7,8,9,10,b."deviceId"
), deduped AS (
  SELECT "userId", "source", "model", "bucketStart", "inputTokens", "outputTokens",
         "reasoningTokens", "cachedTokens", "cacheCreationTokens", "totalTokens", max(copies) AS n
  FROM per_device
  GROUP BY 1,2,3,4,5,6,7,8,9,10
)
INSERT INTO "leaderboard_model_day" (
  "userId", "statDate", "source", "model", "inputTokens", "outputTokens", "reasoningTokens",
  "cachedTokens", "cacheCreationTokens", "totalTokens", "normalBucketCount"
)
SELECT "userId", date_trunc('day', "bucketStart" + interval '8 hours') - interval '8 hours',
       "source", "model", sum("inputTokens" * n), sum("outputTokens" * n), sum("reasoningTokens" * n),
       sum("cachedTokens" * n), sum("cacheCreationTokens" * n), sum("totalTokens" * n),
       coalesce(sum(n) FILTER (WHERE "totalTokens" > 0 AND "totalTokens" < 20000000
                               AND "outputTokens" + "reasoningTokens" < 2000000), 0)
FROM deduped
GROUP BY 1,2,3,4;

-- 修正早期直接求和的 Token 日统计，同时保留已合并的会话指标。
INSERT INTO "leaderboard_user_day" (
  "id", "userId", "statDate", "inputTokens", "outputTokens", "reasoningTokens",
  "cachedTokens", "cacheCreationTokens", "totalTokens", "updatedAt"
)
SELECT gen_random_uuid()::text, "userId", "statDate", sum("inputTokens"), sum("outputTokens"),
       sum("reasoningTokens"), sum("cachedTokens"), sum("cacheCreationTokens"), sum("totalTokens"),
       now() AT TIME ZONE 'UTC'
FROM "leaderboard_model_day"
GROUP BY "userId", "statDate"
ON CONFLICT ("userId", "statDate") DO UPDATE SET
  "inputTokens" = EXCLUDED."inputTokens", "outputTokens" = EXCLUDED."outputTokens",
  "reasoningTokens" = EXCLUDED."reasoningTokens", "cachedTokens" = EXCLUDED."cachedTokens",
  "cacheCreationTokens" = EXCLUDED."cacheCreationTokens", "totalTokens" = EXCLUDED."totalTokens",
  "updatedAt" = EXCLUDED."updatedAt"
WHERE "leaderboard_user_day"."totalTokens" <> EXCLUDED."totalTokens"
   OR "leaderboard_user_day"."inputTokens" <> EXCLUDED."inputTokens"
   OR "leaderboard_user_day"."outputTokens" <> EXCLUDED."outputTokens"
   OR "leaderboard_user_day"."reasoningTokens" <> EXCLUDED."reasoningTokens"
   OR "leaderboard_user_day"."cachedTokens" <> EXCLUDED."cachedTokens"
   OR "leaderboard_user_day"."cacheCreationTokens" <> EXCLUDED."cacheCreationTokens";

UPDATE "leaderboard_user_day" d SET
  "inputTokens" = 0, "outputTokens" = 0, "reasoningTokens" = 0, "cachedTokens" = 0,
  "cacheCreationTokens" = 0, "totalTokens" = 0, "updatedAt" = now() AT TIME ZONE 'UTC'
WHERE d."totalTokens" <> 0 AND NOT EXISTS (
  SELECT 1 FROM "leaderboard_model_day" m WHERE m."userId" = d."userId" AND m."statDate" = d."statDate"
);

ALTER TABLE "leaderboard_model_day" ADD CONSTRAINT "leaderboard_model_day_userId_statDate_fkey" FOREIGN KEY ("userId", "statDate") REFERENCES "leaderboard_user_day"("userId", "statDate") ON DELETE CASCADE ON UPDATE CASCADE;

UPDATE "leaderboard_snapshot" SET "generatedAt" = timestamp '1970-01-01';

COMMIT;
