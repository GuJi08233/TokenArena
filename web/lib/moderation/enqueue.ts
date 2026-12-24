import { startOfShanghaiDay } from "@/lib/leaderboard/date";
import { isLeaderboardEligibleSource } from "@/lib/usage/sources";
import { Prisma } from "../../generated/prisma/client";

// 与用量写入共用事务。连续上传合并 20 秒，持续更新的窗口最多等待两分钟。
// 同时刷新被删除的窗口版本，防止旧任务在删除提交后写回判定。
export async function enqueueModerationJobs(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  userId: string,
  buckets: readonly {
    source: string;
    bucketStart: Date | string;
    changed?: boolean;
  }[],
  sessions: readonly {
    source: string;
    firstMessageAt: Date | string;
    lastMessageAt: Date | string;
    changed?: boolean;
  }[],
) {
  const windows = new Map<
    string,
    { source: string; day: Date; changed: boolean }
  >();
  function touch(source: string, time: Date | string, changed = true) {
    if (!isLeaderboardEligibleSource(source)) return;
    const day = startOfShanghaiDay(new Date(time));
    const key = `${source}:${day.getTime()}`;
    if (!windows.get(key)?.changed) windows.set(key, { source, day, changed });
  }
  for (const b of buckets) touch(b.source, b.bucketStart, b.changed);
  // 会话按半开区间与审核日求交。更新和删除时也传入原区间。
  for (const s of sessions) {
    const first = startOfShanghaiDay(new Date(s.firstMessageAt)).getTime();
    const end = new Date(s.lastMessageAt).getTime();
    for (let day = first; day < end; day += 86_400_000)
      touch(s.source, new Date(day), s.changed);
  }
  if (!windows.size) return;

  // 已出队的窗口重传时仍需检查策略。未变的窗口不打断在途租约、合并或重试。
  await tx.$executeRaw(Prisma.sql`
    WITH windows AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify([...windows.values()])}::jsonb)
        AS w(source text, day timestamp(3), changed boolean)
    )
    INSERT INTO "moderation_job" AS job ("userId","source","statDate","availableAt","queuedAt")
    SELECT ${userId}, source, day, timezone('UTC', now()) + interval '20 seconds', timezone('UTC', now())
    FROM windows
    ON CONFLICT ("userId","source","statDate") DO UPDATE SET
      revision = job.revision + 1,
      attempts = 0, "lastError" = NULL,
      -- 已让位的任务不能因过期的合并上限再次插队。旧证据的失败退避不适用于新证据。
      "availableAt" = CASE WHEN job.attempts > 0 THEN EXCLUDED."availableAt"
        ELSE GREATEST(job."availableAt", LEAST(EXCLUDED."availableAt", job."queuedAt" + interval '2 minutes')) END
    WHERE (job.source, job."statDate") IN (SELECT source, day FROM windows WHERE changed)
  `);
}
