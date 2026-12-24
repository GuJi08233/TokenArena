import { createHash } from "node:crypto";
import {
  buildLeaderboardExclusionBucketNotWhere,
  getActiveLeaderboardExclusions,
  isSessionExcludedFromLeaderboard,
  isWholeAccountExcludedFromLeaderboard,
} from "@/lib/leaderboard/exclusions";
import { prisma } from "@/lib/prisma";
import {
  dedupeCrossDeviceBuckets,
  dedupeCrossDeviceSessions,
} from "@/lib/usage/session-metrics";
import { isLeaderboardEligibleSource } from "@/lib/usage/sources";
import type { Prisma } from "../../generated/prisma/client";
import {
  reviewActivitySlots,
  type SampleBucketFeature,
  shouldTriggerAnomalyTriage,
} from "./anomaly-triage";

export type ReviewWindow = {
  holds?: { reviewId: string; createdById: string | null; reason?: string }[];
  legacyReviewIds?: string[];
  localEvidenceHash?: string;
  emptyWindow?: { source: string; statDate: string };
  buckets: SampleBucketFeature[];
  sessions: {
    firstMessageAt: string;
    lastMessageAt: string;
    activeSeconds: number;
    generationTokens?: number;
  }[];
  duplicates?: {
    crossDeviceExactDupCount: number;
    crossDeviceExactDupRowCount: number;
    crossDeviceExactDupDeviceCount: number;
    crossDeviceExactDupSameHostnameCount: number;
    crossDeviceExactDupSameHostnameDeviceCount: number;
    crossDeviceExactDupOtherHostnameDeviceCount: number;
  };
};

// 保留用量最多的设备是逐签名的计分规则。统计“其他设备”时，每组相互复制的
// 设备只能有一个基准，避免 A、B 轮流胜出时把两台都算作额外设备。
function copyDevices(copies: Iterable<{ device: string; winner: string }>) {
  const roots = new Map<string, string>();
  for (const { device, winner } of copies) {
    const a = roots.get(device) ?? device;
    const b = roots.get(winner) ?? winner;
    const root = a < b ? a : b;
    if (a !== b) {
      for (const [id, parent] of roots) {
        if (parent === a || parent === b) roots.set(id, root);
      }
    }
    roots.set(device, root);
    roots.set(winner, root);
  }
  return [...roots].filter(([id, root]) => id !== root);
}

// 只读取一个来源的一个上海自然日。原始设备标识仅在本地比对，不进入审核数据。
export async function loadReviewWindow(
  {
    userId,
    source,
    statDate,
  }: {
    userId: string;
    source: string;
    statDate: Date;
  },
  db: Prisma.TransactionClient = prisma,
  scope: "day" | "unheld" = "day",
): Promise<ReviewWindow | null> {
  if (!isLeaderboardEligibleSource(source)) return null;
  const range = {
    gte: statDate,
    lt: new Date(statDate.getTime() + 86_400_000),
  };
  const holds: NonNullable<ReviewWindow["holds"]> = [];
  const legacyReviewIds: string[] = [];
  const active = await getActiveLeaderboardExclusions(db, [userId]);
  // 账号排除遮住的用量不能当作清零证据批准。
  if (isWholeAccountExcludedFromLeaderboard(userId, active)) return null;
  const exclusions = active.filter((e) => {
    // 前一天的隔离不能遮住跨午夜会话在本日的并行活动。
    if (
      (e.windowEnd && e.windowEnd < range.gte) ||
      (e.windowStart && e.windowStart >= range.lt)
    )
      return false;
    // 全天重审需要看到原始用量。单独判断范围外风险时，所有生效的隔离都要扣除。
    if (
      scope === "day" &&
      e.reviewId &&
      (e.source === null || e.source === source) &&
      e.windowStart &&
      e.windowEnd
    ) {
      // 旧版可一次隔离多天或多个来源，单日任务不能覆盖整条旧记录的判定。
      if (
        e.source === null ||
        e.windowStart < range.gte ||
        e.windowEnd >= range.lt
      ) {
        legacyReviewIds.push(e.reviewId);
        return false;
      }
      holds.push({
        reviewId: e.reviewId,
        createdById: e.createdById ?? null,
        reason: e.reason,
      });
      return false;
    }
    return true;
  });
  const raw = await db.usageBucket.findMany({
    where: {
      userId,
      source,
      bucketStart: range,
      totalTokens: { gt: 0 },
      NOT: buildLeaderboardExclusionBucketNotWhere(exclusions),
    },
    select: {
      deviceId: true,
      projectKey: true,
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
    orderBy: [
      { bucketStart: "asc" },
      { model: "asc" },
      { deviceId: "asc" },
      { projectKey: "asc" },
    ],
  });
  if (!raw.length) {
    // 清零或删除不能自动解禁。为原隔离生成可复核的空窗口，避免旧页面放行。
    if (!holds.length && !legacyReviewIds.length) return null;
    return {
      buckets: [],
      sessions: [],
      holds,
      legacyReviewIds,
      emptyWindow: { source, statDate: statDate.toISOString() },
    };
  }
  const copies = new Map<
    string,
    { device: string; winner: string; count: number }
  >();
  const signatures = new Set<string>();
  const buckets = dedupeCrossDeviceBuckets(raw, (signature, device, winner) => {
    signatures.add(signature);
    const key = JSON.stringify([device, winner]);
    copies.set(key, {
      device,
      winner,
      count: (copies.get(key)?.count ?? 0) + 1,
    });
  }).map((b) => ({
    source: b.source,
    model: b.model,
    bucketStart: b.bucketStart.toISOString(),
    inputTokens: Number(b.inputTokens),
    outputTokens: Number(b.outputTokens),
    reasoningTokens: Number(b.reasoningTokens),
    cachedTokens: Number(b.cachedTokens),
    cacheCreationTokens: Number(b.cacheCreationTokens),
    totalTokens: Number(b.totalTokens),
  }));
  const others = copyDevices(copies.values());
  // 大多数普通窗口在这里结束，省去会话和设备查询。
  if (
    !holds.length &&
    !legacyReviewIds.length &&
    !shouldTriggerAnomalyTriage({
      buckets,
      duplicates: {
        crossDeviceExactDupCount: signatures.size,
        crossDeviceExactDupDeviceCount: others.length,
      },
    }).triggered
  )
    return null;
  const [rawSessions, devices] = await Promise.all([
    db.usageSession.findMany({
      where: {
        userId,
        source,
        firstMessageAt: { lt: range.lt },
        lastMessageAt: { gt: range.gte },
        activeSeconds: { gt: 0 },
      },
      select: {
        source: true,
        deviceId: true,
        sessionHash: true,
        firstMessageAt: true,
        lastMessageAt: true,
        activeSeconds: true,
        outputTokens: true,
        reasoningTokens: true,
        totalTokens: true,
        messageCount: true,
      },
      orderBy: [
        { firstMessageAt: "asc" },
        { sessionHash: "asc" },
        { deviceId: "asc" },
      ],
    }),
    copies.size
      ? db.device.findMany({
          where: { userId },
          select: { deviceId: true, hostname: true },
        })
      : [],
  ]);
  const slots = reviewActivitySlots(buckets);
  // 除了模型可见的聚合结果，本地指纹还要区分具体项目、设备、重复签名及会话身份。
  // 只读取影响证据的字段，不包含同步时间或展示标签。
  const localEvidence = createHash("sha256");
  for (const b of raw) {
    localEvidence.update(
      JSON.stringify([
        b.deviceId,
        b.projectKey,
        b.model,
        b.bucketStart,
        String(b.inputTokens),
        String(b.outputTokens),
        String(b.reasoningTokens),
        String(b.cachedTokens),
        String(b.cacheCreationTokens),
        String(b.totalTokens),
      ]),
    );
  }
  const sessions = dedupeCrossDeviceSessions(
    rawSessions.filter(
      (s) =>
        slots.some(
          ({ start, end }) =>
            s.firstMessageAt.getTime() < end &&
            s.lastMessageAt.getTime() > start,
        ) &&
        !isSessionExcludedFromLeaderboard(
          { userId, source, firstMessageAt: s.firstMessageAt },
          exclusions,
        ),
    ),
  ).map((s) => {
    localEvidence.update(
      JSON.stringify([
        s.deviceId,
        s.sessionHash,
        String(s.totalTokens),
        s.messageCount,
      ]),
    );
    return {
      firstMessageAt: s.firstMessageAt.toISOString(),
      lastMessageAt: s.lastMessageAt.toISOString(),
      activeSeconds: s.activeSeconds,
      // 跨日会话的总生成量无法可靠分摊到本日。
      generationTokens:
        s.firstMessageAt >= range.gte && s.lastMessageAt <= range.lt
          ? Number(s.outputTokens + s.reasoningTokens)
          : undefined,
    };
  });
  const hosts = new Map(
    devices.map((d) => [d.deviceId, d.hostname.trim().toLowerCase()]),
  );
  let same = 0,
    other = 0;
  for (const [device, root] of others) {
    if (!hosts.get(device) || !hosts.get(root)) continue;
    if (hosts.get(device) === hosts.get(root)) same++;
    else other++;
  }
  let rows = 0,
    sameRows = 0;
  for (const { device, winner, count } of copies.values()) {
    rows += count;
    localEvidence.update(
      JSON.stringify([
        device,
        hosts.get(device),
        winner,
        hosts.get(winner),
        count,
      ]),
    );
    if (hosts.get(device) && hosts.get(device) === hosts.get(winner)) {
      sameRows += count;
    }
  }
  return {
    buckets,
    sessions,
    holds,
    legacyReviewIds,
    localEvidenceHash: localEvidence.digest("hex"),
    duplicates: {
      crossDeviceExactDupCount: signatures.size,
      crossDeviceExactDupRowCount: rows,
      crossDeviceExactDupDeviceCount: others.length,
      crossDeviceExactDupSameHostnameCount: sameRows,
      crossDeviceExactDupSameHostnameDeviceCount: same,
      crossDeviceExactDupOtherHostnameDeviceCount: other,
    },
  };
}
