import { randomUUID } from "node:crypto";
import { getShanghaiDateKey } from "@/lib/leaderboard/date";
import { prisma } from "@/lib/prisma";
import { toUtcTimestampLiteral } from "@/lib/sql-timestamp";
import { withUsageWrite } from "@/lib/usage/write-transaction";
import { type ModerationJob, Prisma } from "../../generated/prisma/client";
import {
  extractUserTelemetryFeatures,
  isReviewPolicyCurrent,
  persistAnomalyReview,
  prepareAnomalyReview,
  reviewInputHash,
  shouldTriggerAnomalyTriage,
} from "./anomaly-triage";
import { loadReviewWindow, type ReviewWindow } from "./window";

const POLL_MS = 10_000;

export async function claimModerationJob() {
  const [job] = await prisma.$queryRaw<ModerationJob[]>(Prisma.sql`
    WITH ready AS (
      SELECT "userId","source","statDate" FROM "moderation_job" AS job
      WHERE "availableAt" <= timezone('UTC',now())
        AND ("leaseUntil" IS NULL OR "leaseUntil" <= timezone('UTC',now()))
        -- 整账号排除时所有窗口都不可见，包括尚未产生过审核记录的新日期。
        AND NOT EXISTS (
          SELECT 1 FROM "leaderboard_exclusion" AS account
          WHERE account."userId" = job."userId" AND account.active
            AND account.source IS NULL AND account."windowStart" IS NULL AND account."windowEnd" IS NULL
        )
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
  providerAttempts?: number,
) {
  // 模型次数绑定输入和策略，数据库只累计连续的内部错误。
  const reason = providerAttempts === undefined ? "worker" : "provider";
  const attempt =
    providerAttempts ?? (job.lastError === "worker" ? job.attempts + 1 : 1);
  const delayMs = Math.min(3_600_000, 30_000 * 2 ** (attempt - 1));
  const { count } = await db.moderationJob.updateMany({
    where: { ...jobKey(job), revision: job.revision },
    data: {
      ...release,
      availableAt: new Date(Date.now() + delayMs),
      attempts: attempt,
      lastError: reason,
    },
  });
  if (count)
    console.warn("[moderation] retry scheduled", {
      reason,
      attempt,
      delayMs,
    });
  return count;
}

// 旧版隔离可能跨多个任务。按来源和日期保留各自的最新证据，不让最后完成的
// 任务覆盖其他日期或原人工决定。新风险仍由本日审核独立隔离。
async function recordLegacyReassessment(
  tx: Prisma.TransactionClient,
  job: ModerationJob,
  window: ReviewWindow,
  inputHash: string,
) {
  const reviews = await tx.usageAnomalyReview.findMany({
    where: {
      userId: job.userId,
      id: { in: window.legacyReviewIds ?? [] },
      status: "quarantined",
      inputHash: null,
    },
    select: { id: true, featuresJson: true },
  });
  const key = `${job.source}:${getShanghaiDateKey(job.statDate)}`;
  for (const review of reviews) {
    const features = review.featuresJson as Prisma.JsonObject;
    const previous = features?.reassessedWindows as
      | Prisma.JsonObject
      | undefined;
    if (
      (previous?.[key] as Prisma.JsonObject | undefined)?.inputHash ===
      inputHash
    )
      continue;
    await tx.usageAnomalyReview.update({
      where: { id: review.id },
      data: {
        archivedAt: null,
        featuresJson: {
          ...features,
          reassessedWindows: {
            ...previous,
            [key]: {
              inputHash,
              bucketCount: window.buckets.length,
              batchTotalTokens: window.buckets.reduce(
                (total, b) => total + b.totalTokens,
                0,
              ),
            },
          },
        },
      },
    });
  }
}

// 全天的触发条件可能仅来自已隔离的桶。额外提醒只展示仍在计分、独立触发
// 审核的证据。复用同一套过滤和去重逻辑，不重复调用模型。
async function prepareUnheldAlert(job: ModerationJob) {
  const window = await loadReviewWindow(job, prisma, "unheld");
  if (!window) return null;
  const { reason } = shouldTriggerAnomalyTriage(window);
  if (!reason) return null;
  const features = await extractUserTelemetryFeatures(job.userId, window);
  if (!features.windowStart || !features.windowEnd) return null;
  return {
    windowStart: new Date(features.windowStart),
    windowEnd: new Date(features.windowEnd),
    triggeredReason: reason,
    features,
  };
}

// 校验租约和版本后再落库。旧任务不得消费模型调用期间新上传的数据。
export async function processModerationJob(job: ModerationJob) {
  const where = jobKey(job);
  try {
    const window = await loadReviewWindow(job);
    const inputHash = window ? reviewInputHash(window) : undefined;
    const review = window
      ? await prepareAnomalyReview(job.userId, window, inputHash)
      : null;
    const unheldAlert =
      review?.holds.length && review.data.status === "pending_review"
        ? await prepareUnheldAlert(job)
        : null;
    const applied = await withUsageWrite(job.userId, async (tx) => {
      if (review && !(await isReviewPolicyCurrent(tx, review.policyHash)))
        return false;
      const claimed = review?.retryProvider
        ? await retryJob(tx, job, review.providerAttempts)
        : (
            await tx.moderationJob.deleteMany({
              where: { ...where, revision: job.revision },
            })
          ).count;
      if (!claimed) return false;
      if (review) await persistAnomalyReview(tx, review, unheldAlert);
      if (window?.legacyReviewIds?.length && inputHash)
        await recordLegacyReassessment(tx, job, window, inputHash);
      // 旧版待审没有指纹，不能在消费任务后再次放行旧页面。连同手动归档的
      // 旧提醒一起标记，防止从归档页对已替换的证据执行隔离。保留原始特征。
      const day = toUtcTimestampLiteral(job.statDate);
      await tx.$executeRaw`
        UPDATE "usage_anomaly_review"
        SET "featuresJson" = "featuresJson" || '{"superseded":true}'::jsonb,
            "archivedAt" = COALESCE("archivedAt", timezone('UTC',now())),
            "updatedAt" = timezone('UTC',now())
        WHERE "userId" = ${job.userId} AND "inputHash" IS NULL AND "reviewedAt" IS NULL
          AND status IN ('pending_review', 'shadow')
          AND (source IS NULL OR source = ${job.source})
          AND "windowStart" < ${day}::timestamp + interval '1 day'
          AND "windowEnd" >= ${day}::timestamp
          AND NOT ("featuresJson" ?| ARRAY['policyHash', 'superseded'])
      `;
      // 复用旧结论时也要清除其他版本的待审提醒。再次出现时重新审核，
      // 人工结论和手动归档不受影响。
      await tx.usageAnomalyReview.updateMany({
        where: {
          userId: job.userId,
          source: job.source,
          windowStart: { gte: job.statDate },
          windowEnd: { lt: new Date(job.statDate.getTime() + 86_400_000) },
          inputHash: { not: null },
          ...(inputHash ? { NOT: { inputHash } } : {}),
          reviewedAt: null,
          archivedAt: null,
          status: { in: ["shadow", "pending_review"] },
        },
        data: { archivedAt: new Date(), inputHash: null },
      });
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
    if (await retryJob(prisma, job)) return;
  }
  // 已过合并上限的热点窗口也须排在当前就绪任务之后。不得释放其他 worker 的租约。
  await prisma.$executeRaw`
    UPDATE "moderation_job" SET "leaseId"=NULL,"leaseUntil"=NULL,
      "availableAt"=GREATEST("availableAt", timezone('UTC',clock_timestamp()))
    WHERE "userId"=${job.userId} AND source=${job.source} AND "statDate"=${toUtcTimestampLiteral(job.statDate)}::timestamp(3)
      AND "leaseId"=${job.leaseId}
  `;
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
