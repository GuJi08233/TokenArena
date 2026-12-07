-- Harden auth/usage indexes and constraints, remove duplicate leaderboard
-- indexes, and rebuild leaderboard_user_day on Shanghai calendar boundaries
-- for the 44 leaderboard-eligible official tool sources.

-- Drop exact duplicate indexes already covered by matching UNIQUE indexes.
DROP INDEX IF EXISTS "leaderboard_user_day_userId_statDate_idx";
DROP INDEX IF EXISTS "leaderboard_snapshot_entry_snapshotId_rank_idx";
DROP INDEX IF EXISTS "leaderboard_period_entry_resultId_rank_idx";

-- Deduplicate any pre-existing (providerId, accountId) duplicates (keeping the
-- earliest link) before enforcing uniqueness on OAuth/credential accounts.
DELETE FROM "account" a
USING "account" b
WHERE a."providerId" = b."providerId"
  AND a."accountId" = b."accountId"
  AND (
    a."createdAt" > b."createdAt"
    OR (a."createdAt" = b."createdAt" AND a."id" > b."id")
  );

-- Enforce unique provider accounts and add cleanup/query indexes.
CREATE UNIQUE INDEX IF NOT EXISTS "account_providerId_accountId_key"
  ON "account"("providerId", "accountId");
CREATE INDEX IF NOT EXISTS "session_expiresAt_idx"
  ON "session"("expiresAt");
CREATE INDEX IF NOT EXISTS "verification_expiresAt_idx"
  ON "verification"("expiresAt");
CREATE INDEX IF NOT EXISTS "Device_userId_lastSeenAt_idx"
  ON "Device"("userId", "lastSeenAt");
CREATE INDEX IF NOT EXISTS "UsageBucket_bucketStart_userId_idx"
  ON "UsageBucket"("bucketStart", "userId");
CREATE INDEX IF NOT EXISTS "UsageBucket_userId_bucketStart_id_idx"
  ON "UsageBucket"("userId", "bucketStart", "id");
CREATE INDEX IF NOT EXISTS "UsageSession_userId_firstMessageAt_id_idx"
  ON "UsageSession"("userId", "firstMessageAt", "id");

-- Rebuild leaderboard_user_day using Shanghai UTC+8 day boundaries:
--   date_trunc('day', ts + INTERVAL '8 hours') - INTERVAL '8 hours'
-- Filtered to the 44 leaderboard-eligible official tool sources (all 46
-- supported tools minus `muse` and `qodercli`).
DELETE FROM "leaderboard_user_day";

WITH eligible_sources(source) AS (
  VALUES
    ('claude-code'),
    ('codex'),
    ('crush'),
    ('cursor'),
    ('gemini-cli'),
    ('copilot-cli'),
    ('opencode'),
    ('cline'),
    ('roo-code'),
    ('kiro'),
    ('qwen-code'),
    ('kimi-code'),
    ('dsh'),
    ('zcode'),
    ('mcode'),
    ('mimocode'),
    ('grok-build'),
    ('droid'),
    ('cherry-studio'),
    ('openclaw'),
    ('hermes'),
    ('qwenpaw'),
    ('pi-coding-agent'),
    ('stepcode'),
    ('oh-my-pi'),
    ('gsd'),
    ('atomcode'),
    ('letcode'),
    ('snow'),
    ('snow-app'),
    ('qoder-cn'),
    ('raft'),
    ('cindy'),
    ('workbuddy'),
    ('workbuddy-ai'),
    ('codebuddy'),
    ('devin'),
    ('alma'),
    ('openmausbot'),
    ('catpaw'),
    ('liveagent'),
    ('agy'),
    ('claude-desktop'),
    ('antigravity')
),
bucket_rows AS (
  SELECT
    b."userId",
    date_trunc('day', b."bucketStart" + INTERVAL '8 hours') - INTERVAL '8 hours' AS "statDate",
    COALESCE(SUM(b."inputTokens"), 0)::BIGINT AS "inputTokens",
    COALESCE(SUM(b."outputTokens"), 0)::BIGINT AS "outputTokens",
    COALESCE(SUM(b."reasoningTokens"), 0)::BIGINT AS "reasoningTokens",
    COALESCE(SUM(b."cachedTokens"), 0)::BIGINT AS "cachedTokens",
    COALESCE(SUM(b."cacheCreationTokens"), 0)::BIGINT AS "cacheCreationTokens",
    COALESCE(SUM(b."totalTokens"), 0)::BIGINT AS "totalTokens"
  FROM "UsageBucket" b
  INNER JOIN eligible_sources e ON e.source = b."source"
  GROUP BY b."userId", "statDate"
),
session_rows AS (
  SELECT
    s."userId",
    date_trunc('day', s."firstMessageAt" + INTERVAL '8 hours') - INTERVAL '8 hours' AS "statDate",
    LEAST(COALESCE(SUM(s."activeSeconds"), 0), 2147483647)::INTEGER AS "activeSeconds",
    LEAST(COUNT(*), 2147483647)::INTEGER AS "sessions",
    LEAST(COALESCE(SUM(s."messageCount"), 0), 2147483647)::INTEGER AS "messages",
    LEAST(COALESCE(SUM(s."userMessageCount"), 0), 2147483647)::INTEGER AS "userMessages"
  FROM "UsageSession" s
  INNER JOIN eligible_sources e ON e.source = s."source"
  GROUP BY s."userId", "statDate"
),
merged AS (
  SELECT
    COALESCE(bucket_rows."userId", session_rows."userId") AS "userId",
    COALESCE(bucket_rows."statDate", session_rows."statDate") AS "statDate",
    COALESCE(bucket_rows."inputTokens", 0)::BIGINT AS "inputTokens",
    COALESCE(bucket_rows."outputTokens", 0)::BIGINT AS "outputTokens",
    COALESCE(bucket_rows."reasoningTokens", 0)::BIGINT AS "reasoningTokens",
    COALESCE(bucket_rows."cachedTokens", 0)::BIGINT AS "cachedTokens",
    COALESCE(bucket_rows."cacheCreationTokens", 0)::BIGINT AS "cacheCreationTokens",
    COALESCE(bucket_rows."totalTokens", 0)::BIGINT AS "totalTokens",
    COALESCE(session_rows."activeSeconds", 0)::INTEGER AS "activeSeconds",
    COALESCE(session_rows."sessions", 0)::INTEGER AS "sessions",
    COALESCE(session_rows."messages", 0)::INTEGER AS "messages",
    COALESCE(session_rows."userMessages", 0)::INTEGER AS "userMessages"
  FROM bucket_rows
  FULL OUTER JOIN session_rows
    ON bucket_rows."userId" = session_rows."userId"
   AND bucket_rows."statDate" = session_rows."statDate"
)
INSERT INTO "leaderboard_user_day" (
  "id",
  "userId",
  "statDate",
  "inputTokens",
  "outputTokens",
  "reasoningTokens",
  "cachedTokens",
  "cacheCreationTokens",
  "totalTokens",
  "activeSeconds",
  "sessions",
  "messages",
  "userMessages",
  "createdAt",
  "updatedAt"
)
SELECT
  md5(merged."userId" || ':' || merged."statDate"::TEXT) AS "id",
  merged."userId",
  merged."statDate",
  merged."inputTokens",
  merged."outputTokens",
  merged."reasoningTokens",
  merged."cachedTokens",
  merged."cacheCreationTokens",
  merged."totalTokens",
  merged."activeSeconds",
  merged."sessions",
  merged."messages",
  merged."userMessages",
  CURRENT_TIMESTAMP AT TIME ZONE 'UTC',
  CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
FROM merged
WHERE NOT (
  merged."sessions" = 0
  AND merged."totalTokens" = 0
  AND merged."inputTokens" = 0
  AND merged."outputTokens" = 0
  AND merged."reasoningTokens" = 0
  AND merged."cachedTokens" = 0
  AND merged."cacheCreationTokens" = 0
);

DELETE FROM "leaderboard_user_day"
WHERE "sessions" = 0
  AND "totalTokens" = 0
  AND "inputTokens" = 0
  AND "outputTokens" = 0
  AND "reasoningTokens" = 0
  AND "cachedTokens" = 0
  AND "cacheCreationTokens" = 0;

-- Invalidate cached snapshots (cascades to leaderboard_snapshot_entry).
DELETE FROM "leaderboard_snapshot";
