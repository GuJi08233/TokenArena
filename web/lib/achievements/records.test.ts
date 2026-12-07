import { describe, expect, it } from "vitest";
import {
  buildAchievementAwardPlan,
  MAX_THRESHOLD_STEP_AWARDS,
  mergeAchievementRecords,
  type StoredAchievementRecord,
} from "./records";
import type { AchievementStatus } from "./types";

function createStatus(
  overrides: Partial<AchievementStatus> & Pick<AchievementStatus, "code">,
): AchievementStatus {
  const { code, ...rest } = overrides;
  return {
    category: "volume",
    tier: "bronze",
    iconKey: "coins",
    points: 10,
    titleKey: `achievements.items.${code}.title`,
    descriptionKey: `achievements.items.${code}.description`,
    order: 1,
    unlocked: true,
    isQualifiedNow: true,
    unlockedAt: "2026-04-01T00:00:00.000Z",
    firstAwardedAt: null,
    lastAwardedAt: null,
    awardCount: 0,
    progress: {
      current: 0,
      target: 1,
      ratio: 0,
      unit: "count",
    },
    code,
    ...rest,
  };
}

function createRecord(
  overrides: Partial<StoredAchievementRecord> &
    Pick<StoredAchievementRecord, "code">,
): StoredAchievementRecord {
  const { code, ...rest } = overrides;
  return {
    awardCount: 0,
    firstAwardedAt: null,
    lastAwardedAt: null,
    state: null,
    code,
    ...rest,
  };
}

describe("buildAchievementAwardPlan", () => {
  it("issues one award per newly crossed cumulative threshold step", () => {
    const plan = buildAchievementAwardPlan({
      userId: "user_1",
      evaluatedAt: "2026-04-01T00:00:00.000Z",
      source: "ingest",
      statuses: [
        createStatus({
          code: "sessions_200",
          progress: {
            current: 450,
            target: 200,
            ratio: 1,
            unit: "count",
          },
        }),
      ],
      records: [createRecord({ code: "sessions_200", awardCount: 1 })],
    });

    expect(plan.awards.map((award) => award.dedupeKey)).toEqual([
      "user_1:sessions_200:step:2",
    ]);
    expect(plan.records.get("sessions_200")).toMatchObject({
      awardCount: 2,
      lastAwardedAt: "2026-04-01T00:00:00.000Z",
    });
  });

  it("emits a single bounded delta award for huge threshold_step jumps instead of looping per step", () => {
    // 5e14 tokens / 1e7 target = 50,000,000 raw steps; must stay O(1) and cap at MAX_THRESHOLD_STEP_AWARDS.
    const plan = buildAchievementAwardPlan({
      userId: "user_1",
      evaluatedAt: "2026-04-01T00:00:00.000Z",
      source: "ingest",
      statuses: [
        createStatus({
          code: "tokens_100k",
          points: 10,
          progress: {
            current: 500_000_000_000_000,
            target: 10_000_000,
            ratio: 1,
            unit: "tokens",
          },
        }),
      ],
      records: [],
    });

    expect(plan.awards).toHaveLength(1);
    expect(plan.awards[0]).toMatchObject({
      code: "tokens_100k",
      dedupeKey: `user_1:tokens_100k:step:1-${MAX_THRESHOLD_STEP_AWARDS}`,
      pointsAwarded: 10 * MAX_THRESHOLD_STEP_AWARDS,
      context: {
        current: 500_000_000_000_000,
        target: 10_000_000,
        unit: "tokens",
        fromStep: 1,
        toStep: MAX_THRESHOLD_STEP_AWARDS,
        stepsAwarded: MAX_THRESHOLD_STEP_AWARDS,
      },
    });
    expect(plan.records.get("tokens_100k")).toMatchObject({
      awardCount: MAX_THRESHOLD_STEP_AWARDS,
      lastAwardedAt: "2026-04-01T00:00:00.000Z",
    });

    // Once capped, further uploads emit nothing.
    const nextPlan = buildAchievementAwardPlan({
      userId: "user_1",
      evaluatedAt: "2026-04-02T00:00:00.000Z",
      source: "ingest",
      statuses: [
        createStatus({
          code: "tokens_100k",
          points: 10,
          progress: {
            current: 900_000_000_000_000,
            target: 10_000_000,
            ratio: 1,
            unit: "tokens",
          },
        }),
      ],
      records: [
        plan.records.get("tokens_100k") ??
          createRecord({ code: "tokens_100k" }),
      ],
    });

    expect(nextPlan.awards).toHaveLength(0);
    expect(nextPlan.records.get("tokens_100k")?.awardCount).toBe(
      MAX_THRESHOLD_STEP_AWARDS,
    );
  });

  it("awards streak, craft, and all-time rank badges once so POST+DELETE cannot farm score", () => {
    for (const code of [
      "streak_3",
      "streak_7",
      "streak_14",
      "streak_30",
      "reasoning_25",
      "reasoning_40",
      "cache_15",
      "cache_30",
      "project_focus_70",
      "project_focus_90",
      "leaderboard_all_time_top100",
      "leaderboard_all_time_top10",
      "leaderboard_all_time_first",
    ] as const) {
      const first = buildAchievementAwardPlan({
        userId: "user_1",
        evaluatedAt: "2026-04-01T00:00:00.000Z",
        source: "ingest",
        statuses: [createStatus({ code })],
        records: [],
      });

      expect(first.awards.map((award) => award.dedupeKey)).toEqual([
        `user_1:${code}:award:1`,
      ]);
      expect(first.records.get(code)).toMatchObject({ awardCount: 1 });

      // Drop below threshold (e.g., DELETE /api/usage/ingest), then re-qualify.
      const dropped = buildAchievementAwardPlan({
        userId: "user_1",
        evaluatedAt: "2026-04-02T00:00:00.000Z",
        source: "ingest",
        statuses: [
          createStatus({
            code,
            unlocked: false,
            isQualifiedNow: false,
            unlockedAt: null,
          }),
        ],
        records: [first.records.get(code) ?? createRecord({ code })],
      });
      expect(dropped.awards).toHaveLength(0);

      const requalified = buildAchievementAwardPlan({
        userId: "user_1",
        evaluatedAt: "2026-04-03T00:00:00.000Z",
        source: "ingest",
        statuses: [createStatus({ code })],
        records: [
          createRecord({
            code,
            awardCount: 1,
            state: { lastQualified: false },
          }),
        ],
      });

      expect(requalified.awards).toHaveLength(0);
      expect(requalified.records.get(code)).toMatchObject({ awardCount: 1 });
    }
  });

  it("awards a social threshold once, however often it is re-crossed", () => {
    // Unfollowing and following again used to re-issue these on demand.
    for (const code of [
      "following_10",
      "followers_10",
      "mutual_3",
      "mutual_10",
    ] as const) {
      const requalified = buildAchievementAwardPlan({
        userId: "user_1",
        evaluatedAt: "2026-04-02T00:00:00.000Z",
        source: "social",
        statuses: [createStatus({ code })],
        records: [
          createRecord({
            code,
            awardCount: 1,
            state: { lastQualified: false },
          }),
        ],
      });

      expect(requalified.awards).toHaveLength(0);
      expect(requalified.records.get(code)).toMatchObject({ awardCount: 1 });
    }
  });

  it("keeps recurring leaderboard period badges out of generic achievement sync", () => {
    const plan = buildAchievementAwardPlan({
      userId: "user_1",
      evaluatedAt: "2026-04-01T00:00:00.000Z",
      source: "manual",
      statuses: [
        createStatus({
          code: "leaderboard_week_top50",
          progress: {
            current: 39,
            target: 1,
            ratio: 1,
            unit: "count",
          },
        }),
      ],
      records: [],
    });

    expect(plan.awards).toHaveLength(0);
    expect(plan.records.get("leaderboard_week_top50")).toBeUndefined();
  });
});

describe("mergeAchievementRecords", () => {
  it("marks badges as unlocked from stored awards and exposes the count for UI badges", () => {
    const statuses = mergeAchievementRecords(
      [
        createStatus({
          code: "leaderboard_month_top50",
          unlocked: false,
          isQualifiedNow: false,
          unlockedAt: null,
          progress: {
            current: 0,
            target: 1,
            ratio: 0,
            unit: "count",
          },
        }),
      ],
      new Map([
        [
          "leaderboard_month_top50",
          createRecord({
            code: "leaderboard_month_top50",
            awardCount: 3,
            firstAwardedAt: "2026-02-01T20:00:00.000Z",
            lastAwardedAt: "2026-04-01T20:00:00.000Z",
          }),
        ],
      ]),
    );

    expect(statuses[0]).toMatchObject({
      unlocked: true,
      isQualifiedNow: false,
      awardCount: 3,
      unlockedAt: "2026-04-01T20:00:00.000Z",
      firstAwardedAt: "2026-02-01T20:00:00.000Z",
      lastAwardedAt: "2026-04-01T20:00:00.000Z",
    });
  });
});
