-- Muse is tracked via token buckets only (no per-session rows).
-- Remove historical Muse rows from "UsageSession" and resync cached session
-- aggregates without modifying any "UsageBucket" token counts.

CREATE TEMP TABLE "_deleted_muse_days" AS
SELECT DISTINCT
  "userId",
  date_trunc('day', "firstMessageAt" + INTERVAL '8 hours') - INTERVAL '8 hours' AS "statDate"
FROM "UsageSession"
WHERE "source" = 'muse';

DELETE FROM "UsageSession"
WHERE "source" = 'muse';

UPDATE "leaderboard_user_day" d
SET
  "activeSeconds" = r."activeSeconds",
  "sessions" = r."sessions",
  "messages" = r."messages",
  "userMessages" = r."userMessages",
  "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
FROM (
  SELECT
    a."userId",
    a."statDate",
    LEAST(COALESCE(SUM(s."activeSeconds"), 0), 2147483647)::integer AS "activeSeconds",
    LEAST(COUNT(s."id"), 2147483647)::integer AS "sessions",
    LEAST(COALESCE(SUM(s."messageCount"), 0), 2147483647)::integer AS "messages",
    LEAST(COALESCE(SUM(s."userMessageCount"), 0), 2147483647)::integer AS "userMessages"
  FROM "_deleted_muse_days" a
  LEFT JOIN "UsageSession" s
    ON s."userId" = a."userId"
   AND s."firstMessageAt" >= a."statDate"
   AND s."firstMessageAt" < a."statDate" + INTERVAL '1 day'
  GROUP BY a."userId", a."statDate"
) r
WHERE d."userId" = r."userId"
  AND d."statDate" = r."statDate";

DELETE FROM "leaderboard_user_day" d
USING "_deleted_muse_days" a
WHERE d."userId" = a."userId"
  AND d."statDate" = a."statDate"
  AND d."sessions" = 0
  AND d."totalTokens" = 0
  AND d."inputTokens" = 0
  AND d."outputTokens" = 0
  AND d."reasoningTokens" = 0
  AND d."cachedTokens" = 0
  AND d."cacheCreationTokens" = 0;

UPDATE "user_arena_summary" u
SET
  "totalActiveSeconds" = COALESCE(s."totalActiveSeconds", 0),
  "totalSessions" = COALESCE(s."totalSessions", 0),
  "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
FROM (
  SELECT DISTINCT "userId"
  FROM "_deleted_muse_days"
) affected
LEFT JOIN (
  SELECT
    "userId",
    LEAST(COALESCE(SUM("activeSeconds"), 0), 2147483647)::integer AS "totalActiveSeconds",
    LEAST(COUNT(*), 2147483647)::integer AS "totalSessions"
  FROM "UsageSession"
  WHERE "userId" IN (SELECT DISTINCT "userId" FROM "_deleted_muse_days")
  GROUP BY "userId"
) s ON s."userId" = affected."userId"
WHERE u."userId" = affected."userId";

DELETE FROM "leaderboard_snapshot"
WHERE EXISTS (SELECT 1 FROM "_deleted_muse_days");

DROP TABLE IF EXISTS "_deleted_muse_days";
