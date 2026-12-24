import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { withUsageWrite } from "@/lib/usage/write-transaction";
import { type ModerationJob, Prisma } from "../../generated/prisma/client";
import {
  isReviewPolicyCurrent,
  persistAnomalyReview,
  prepareAnomalyReview,
} from "./anomaly-triage";
import { loadReviewWindow } from "./window";

const POLL_MS = 10_000;

export async function claimModerationJob() {
  const [job] = await prisma.$queryRaw<ModerationJob[]>(Prisma.sql`
    WITH ready AS (
      SELECT "userId","source","statDate" FROM "moderation_job"
      WHERE "availableAt" <= timezone('UTC',now())
        AND ("leaseUntil" IS NULL OR "leaseUntil" <= timezone('UTC',now()))
      ORDER BY "availableAt","statDate"
      LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE "moderation_job" AS j
    SET "leaseId"=${randomUUID()}, "leaseUntil"=timezone('UTC',now()) + interval '5 minutes'
    FROM ready WHERE (j."userId",j."source",j."statDate")=(ready."userId",ready."source",ready."statDate")
    RETURNING j.*
  `);
  return job ?? null;
}

function jobKey({ userId, source, statDate, leaseId }: ModerationJob) {
  return { userId, source, statDate, leaseId };
}

const release = { leaseId: null, leaseUntil: null };

async function retryJob(
  db: Prisma.TransactionClient,
  job: ModerationJob,
  reason: "provider" | "worker",
) {
  const delayMs = Math.min(3_600_000, 30_000 * 2 ** job.attempts);
  const { count } = await db.moderationJob.updateMany({
    where: { ...jobKey(job), revision: job.revision },
    data: {
      ...release,
      availableAt: new Date(Date.now() + delayMs),
      attempts: { increment: 1 },
      lastError: reason,
    },
  });
  if (count)
    console.warn("[moderation] retry scheduled", {
      reason,
      attempt: job.attempts + 1,
      delayMs,
    });
  return count;
}

// 校验租约和版本后再落库。旧任务不得消费模型调用期间新上传的数据。
export async function processModerationJob(job: ModerationJob) {
  const where = jobKey(job);
  try {
    const window = await loadReviewWindow(job);
    const review = window
      ? await prepareAnomalyReview(job.userId, window)
      : null;
    const applied = await withUsageWrite(job.userId, async (tx) => {
      if (review && !(await isReviewPolicyCurrent(tx, review.policyHash)))
        return false;
      const claimed = review?.retryProvider
        ? await retryJob(tx, job, "provider")
        : (
            await tx.moderationJob.deleteMany({
              where: { ...where, revision: job.revision },
            })
          ).count;
      if (!claimed) return false;
      if (review) await persistAnomalyReview(tx, review);
      if (!window) {
        // 更正或删除后归档旧风险并清除复用键。再次出现时重新审核，
        // 避免已退出待审列表的记录永久遮住新风险。人工结论和手动归档不受影响。
        await tx.usageAnomalyReview.updateMany({
          where: {
            userId: job.userId,
            source: job.source,
            windowStart: { gte: job.statDate },
            windowEnd: { lt: new Date(job.statDate.getTime() + 86_400_000) },
            inputHash: { not: null },
            reviewedAt: null,
            archivedAt: null,
            status: { in: ["shadow", "pending_review"] },
          },
          data: { archivedAt: new Date(), inputHash: null },
        });
      }
      if (review?.incomplete && !review.retryProvider)
        console.warn(
          "[moderation] provider retries exhausted; retained for review",
        );
      return true;
    });
    if (applied) return;
  } catch (error) {
    console.error(
      "[moderation] job failed",
      error instanceof Error ? error.name : "unknown",
    );
    if (await retryJob(prisma, job, "worker")) return;
  }
  await prisma.moderationJob.updateMany({ where, data: release });
}

// 每个 Node 进程串行处理，空闲时只探测一次索引。模型客户端另有请求并发上限。
export function startModerationWorker() {
  const state = globalThis as typeof globalThis & {
    moderationWorkerStarted?: boolean;
  };
  if (state.moderationWorkerStarted) return;
  state.moderationWorkerStarted = true;
  async function poll() {
    let delay = POLL_MS;
    try {
      const job = await claimModerationJob();
      if (job) {
        await processModerationJob(job);
        delay = 50;
      }
    } catch (error) {
      console.error(
        "[moderation] queue unavailable",
        error instanceof Error ? error.name : "unknown",
      );
    } finally {
      setTimeout(poll, delay).unref();
    }
  }
  void poll();
}
