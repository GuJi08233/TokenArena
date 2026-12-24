import { startOfShanghaiDay } from "@/lib/leaderboard/date";
import { isLeaderboardEligibleSource } from "@/lib/usage/sources";
import { Prisma } from "../../generated/prisma/client";

// 与用量写入共用事务。连续上传合并 20 秒，持续更新的窗口最多等待两分钟。
// 同时刷新被删除的窗口版本，防止旧任务在删除提交后写回判定。
export async function enqueueModerationJobs(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  userId: string,
  buckets: readonly { source: string; bucketStart: Date | string }[],
  sessions: readonly { source: string; firstMessageAt: Date | string }[],
) {
  const windows = new Map<string, { source: string; day: Date }>();
  function touch(source: string, time: Date | string) {
    if (!isLeaderboardEligibleSource(source)) return;
    const day = startOfShanghaiDay(new Date(time));
    windows.set(`${source}:${day.getTime()}`, { source, day });
  }
  for (const b of buckets) touch(b.source, b.bucketStart);
  for (const s of sessions) touch(s.source, s.firstMessageAt);
  if (!windows.size) return;

  // 删除整台设备时可能涉及多年历史。一次绑定所有窗口，避免大量占位符。
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "moderation_job" AS job ("userId","source","statDate","availableAt","queuedAt")
    SELECT ${userId}, source, day, timezone('UTC', now()) + interval '20 seconds', timezone('UTC', now())
    FROM jsonb_to_recordset(${JSON.stringify([...windows.values()])}::jsonb) AS w(source text, day timestamp(3))
    ON CONFLICT ("userId","source","statDate") DO UPDATE SET
      revision = job.revision + 1,
      "availableAt" = CASE WHEN job.attempts > 0 THEN job."availableAt"
        ELSE LEAST(EXCLUDED."availableAt", job."queuedAt" + interval '2 minutes') END
  `);
}
