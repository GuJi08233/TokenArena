import { countToPgInteger } from "@/lib/token-counts";
import type {
  AchievementAwardSource,
  Prisma,
} from "../../generated/prisma/client";
import type { AchievementCode, AchievementStatus } from "./types";

/**
 * Hard ceiling on cumulative steps awarded for any single `threshold_step`
 * achievement. Keeps both `awardCount` and Arena score well within PostgreSQL
 * 32-bit `integer` bounds while leaving room far beyond Lv.10.
 */
export const MAX_THRESHOLD_STEP_AWARDS = 10_000;

type RepeatRule =
  | { mode: "once" }
  | { mode: "threshold_step" }
  | { mode: "external" };

type StoredAchievementState = {
  lastQualified?: boolean;
};

export type StoredAchievementRecord = {
  code: AchievementCode;
  awardCount: number;
  firstAwardedAt: string | null;
  lastAwardedAt: string | null;
  state: StoredAchievementState | null;
};

export type PlannedAchievementAward = {
  userId: string;
  code: AchievementCode;
  awardedAt: string;
  source: AchievementAwardSource;
  dedupeKey: string;
  pointsAwarded: number;
  progressValue: number;
  thresholdValue: number;
  context: Prisma.InputJsonValue;
};

/**
 * How often each achievement can be awarded.
 *
 * Social, streak, craft (`reasoning_*`, `cache_*`, `project_focus_*`), and
 * all-time rank achievements all fall under the default `once`. As `recross`
 * awards, repeating `POST` + `DELETE /api/usage/ingest`, toggling profile
 * visibility, or unfollowing and following again re-issued them on demand to
 * farm Arena points indefinitely.
 */
function getRepeatRule(code: AchievementCode): RepeatRule {
  switch (code) {
    case "leaderboard_day_top50":
    case "leaderboard_week_top50":
    case "leaderboard_month_top50":
      return { mode: "external" };
    case "active_days_7":
    case "active_days_30":
    case "active_days_100":
    case "active_days_365":
    case "tokens_100k":
    case "tokens_1m":
    case "tokens_10m":
    case "tokens_1b":
    case "tokens_10b":
    case "tokens_100b":
    case "sessions_200":
    case "sessions_1k":
    case "sessions_5k":
    case "sessions_20k":
    case "sessions_100k":
    case "spend_usd_100":
    case "spend_usd_1k":
    case "spend_usd_5k":
    case "spend_usd_20k":
    case "spend_usd_100k":
    case "active_hours_10":
    case "active_hours_100":
    case "active_hours_200":
    case "active_hours_500":
    case "active_hours_2000":
      return { mode: "threshold_step" };
    default:
      return { mode: "once" };
  }
}

function createAward(input: {
  userId: string;
  code: AchievementCode;
  awardedAt: string;
  source: AchievementAwardSource;
  dedupeKey: string;
  status: AchievementStatus;
  pointsAwarded?: number;
  context?: Record<string, number | string>;
}): PlannedAchievementAward {
  return {
    userId: input.userId,
    code: input.code,
    awardedAt: input.awardedAt,
    source: input.source,
    dedupeKey: input.dedupeKey,
    pointsAwarded: countToPgInteger(input.pointsAwarded ?? input.status.points),
    progressValue: input.status.progress.current,
    thresholdValue: input.status.progress.target,
    context: {
      current: input.status.progress.current,
      target: input.status.progress.target,
      unit: input.status.progress.unit,
      ...(input.context ?? {}),
    },
  };
}

function cloneRecord(
  code: AchievementCode,
  record?: StoredAchievementRecord,
): StoredAchievementRecord {
  return {
    code,
    awardCount: Math.max(0, countToPgInteger(record?.awardCount ?? 0)),
    firstAwardedAt: record?.firstAwardedAt ?? null,
    lastAwardedAt: record?.lastAwardedAt ?? null,
    state: record?.state ?? null,
  };
}

export function buildAchievementAwardPlan(input: {
  userId: string;
  evaluatedAt: string;
  source: AchievementAwardSource;
  statuses: AchievementStatus[];
  records: StoredAchievementRecord[];
}) {
  const records = new Map(input.records.map((record) => [record.code, record]));
  const nextRecords = new Map(records);
  const awards: PlannedAchievementAward[] = [];

  for (const status of input.statuses) {
    const rule = getRepeatRule(status.code);

    if (rule.mode === "external") {
      continue;
    }

    const record = cloneRecord(status.code, records.get(status.code));

    if (rule.mode === "once") {
      if (status.isQualifiedNow && record.awardCount === 0) {
        const awardedAt = status.unlockedAt ?? input.evaluatedAt;
        awards.push(
          createAward({
            userId: input.userId,
            code: status.code,
            awardedAt,
            source: input.source,
            dedupeKey: `${input.userId}:${status.code}:award:1`,
            status,
          }),
        );
        record.awardCount = 1;
        record.firstAwardedAt = awardedAt;
        record.lastAwardedAt = awardedAt;
      }
    }

    if (rule.mode === "threshold_step") {
      const rawStep =
        status.progress.target > 0 && Number.isFinite(status.progress.current)
          ? Math.floor(
              Math.max(0, status.progress.current) / status.progress.target,
            )
          : 0;
      const currentStep = Math.min(MAX_THRESHOLD_STEP_AWARDS, rawStep);

      if (currentStep > record.awardCount) {
        const fromStep = record.awardCount + 1;
        const stepsAwarded = currentStep - record.awardCount;
        const awardedAt =
          fromStep === 1 && stepsAwarded === 1 && status.unlockedAt
            ? status.unlockedAt
            : input.evaluatedAt;
        // Emit one aggregated delta row per synchronization instead of one row
        // per step so a large jump stays O(1) in heap and database writes.
        const dedupeKey =
          stepsAwarded === 1
            ? `${input.userId}:${status.code}:step:${currentStep}`
            : `${input.userId}:${status.code}:step:${fromStep}-${currentStep}`;

        awards.push(
          createAward({
            userId: input.userId,
            code: status.code,
            awardedAt,
            source: input.source,
            dedupeKey,
            status,
            pointsAwarded: status.points * stepsAwarded,
            context:
              stepsAwarded > 1
                ? { fromStep, toStep: currentStep, stepsAwarded }
                : undefined,
          }),
        );
        record.awardCount = currentStep;
        record.firstAwardedAt =
          record.firstAwardedAt ?? status.unlockedAt ?? input.evaluatedAt;
        record.lastAwardedAt = input.evaluatedAt;
      }
    }

    if (
      record.awardCount > 0 ||
      record.state?.lastQualified !== undefined ||
      records.has(status.code)
    ) {
      nextRecords.set(status.code, record);
    }
  }

  return {
    awards,
    records: nextRecords,
  };
}

export function mergeAchievementRecords(
  statuses: AchievementStatus[],
  records: Map<AchievementCode, StoredAchievementRecord>,
) {
  return statuses.map((status) => {
    const record = records.get(status.code);

    return {
      ...status,
      unlocked: (record?.awardCount ?? 0) > 0,
      unlockedAt: record?.lastAwardedAt ?? null,
      firstAwardedAt: record?.firstAwardedAt ?? null,
      lastAwardedAt: record?.lastAwardedAt ?? null,
      awardCount: record?.awardCount ?? 0,
    } satisfies AchievementStatus;
  });
}
