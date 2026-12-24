import {
  buildLeaderboardExclusionBucketNotWhere,
  getActiveLeaderboardExclusions,
  isSessionExcludedFromLeaderboard,
} from "@/lib/leaderboard/exclusions";
import { prisma } from "@/lib/prisma";
import {
  dedupeCrossDeviceBuckets,
  dedupeCrossDeviceSessions,
} from "@/lib/usage/session-metrics";
import { isLeaderboardEligibleSource } from "@/lib/usage/sources";
import {
  type SampleBucketFeature,
  shouldTriggerAnomalyTriage,
} from "./anomaly-triage";

export type ReviewWindow = {
  buckets: SampleBucketFeature[];
  sessions: {
    firstMessageAt: string;
    lastMessageAt: string;
    activeSeconds: number;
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

// 只读取一个来源的一个上海自然日。原始设备标识仅在本地比对，不进入审核数据。
export async function loadReviewWindow({
  userId,
  source,
  statDate,
}: {
  userId: string;
  source: string;
  statDate: Date;
}): Promise<ReviewWindow | null> {
  if (!isLeaderboardEligibleSource(source)) return null;
  const range = {
    gte: statDate,
    lt: new Date(statDate.getTime() + 86_400_000),
  };
  const exclusions = await getActiveLeaderboardExclusions(prisma, [userId]);
  const raw = await prisma.usageBucket.findMany({
    where: {
      userId,
      source,
      bucketStart: range,
      NOT: buildLeaderboardExclusionBucketNotWhere(exclusions),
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
    orderBy: [
      { bucketStart: "asc" },
      { model: "asc" },
      { deviceId: "asc" },
      { projectKey: "asc" },
    ],
  });
  if (!raw.length) return null;
  const copies = new Map<
    string,
    { device: string; winner: string; count: number }
  >();
  const signatures = new Set<string>();
  const all = new Set<string>();
  const buckets = dedupeCrossDeviceBuckets(raw, (signature, device, winner) => {
    signatures.add(signature);
    all.add(device);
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
  // 大多数普通窗口在这里结束，省去会话和设备查询。
  if (
    !shouldTriggerAnomalyTriage({
      buckets,
      duplicates: {
        crossDeviceExactDupCount: signatures.size,
        crossDeviceExactDupDeviceCount: all.size,
      },
    }).triggered
  )
    return null;
  const [rawSessions, devices] = await Promise.all([
    prisma.usageSession.findMany({
      where: { userId, source, firstMessageAt: range },
      select: {
        source: true,
        sessionHash: true,
        firstMessageAt: true,
        lastMessageAt: true,
        activeSeconds: true,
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
      ? prisma.device.findMany({
          where: { userId },
          select: { deviceId: true, hostname: true },
        })
      : [],
  ]);
  const sessions = dedupeCrossDeviceSessions(
    rawSessions.filter(
      (s) =>
        !isSessionExcludedFromLeaderboard(
          { userId, source, firstMessageAt: s.firstMessageAt },
          exclusions,
        ),
    ),
  ).map((s) => ({
    firstMessageAt: s.firstMessageAt.toISOString(),
    lastMessageAt: s.lastMessageAt.toISOString(),
    activeSeconds: s.activeSeconds,
  }));
  const hosts = new Map(
    devices.map((d) => [d.deviceId, d.hostname.trim().toLowerCase()]),
  );
  const same = new Set<string>(),
    other = new Set<string>();
  let rows = 0,
    sameRows = 0;
  for (const { device, winner, count } of copies.values()) {
    rows += count;
    if (hosts.get(device) && hosts.get(device) === hosts.get(winner)) {
      same.add(device);
      sameRows += count;
    } else if (hosts.get(device) && hosts.get(winner)) {
      other.add(device);
    }
  }
  return {
    buckets,
    sessions,
    duplicates: {
      crossDeviceExactDupCount: signatures.size,
      crossDeviceExactDupRowCount: rows,
      crossDeviceExactDupDeviceCount: all.size,
      crossDeviceExactDupSameHostnameCount: sameRows,
      crossDeviceExactDupSameHostnameDeviceCount: same.size,
      crossDeviceExactDupOtherHostnameDeviceCount: other.size,
    },
  };
}
