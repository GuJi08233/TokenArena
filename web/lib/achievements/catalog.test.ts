import { describe, expect, it } from "vitest";
import {
  achievementDefinitionMap,
  achievementDefinitions,
  getAchievementCountBadgeValue,
  getAchievementRepeatRule,
  repeatableAchievementCodes,
} from "./catalog";

describe("achievementDefinitions", () => {
  it("is a non-empty array with correct structure", () => {
    expect(Array.isArray(achievementDefinitions)).toBe(true);
    expect(achievementDefinitions.length).toBeGreaterThan(0);

    for (const def of achievementDefinitions) {
      expect(def).toHaveProperty("code");
      expect(def).toHaveProperty("category");
      expect(def).toHaveProperty("tier");
      expect(def).toHaveProperty("iconKey");
      expect(def).toHaveProperty("points");
      expect(def).toHaveProperty("titleKey");
      expect(def).toHaveProperty("descriptionKey");
      expect(def).toHaveProperty("order");
      expect(typeof def.points).toBe("number");
      expect(typeof def.order).toBe("number");
    }
  });
});

describe("achievementDefinitionMap", () => {
  it("has entries for all definitions", () => {
    expect(achievementDefinitionMap.size).toBe(achievementDefinitions.length);

    for (const def of achievementDefinitions) {
      expect(achievementDefinitionMap.has(def.code)).toBe(true);
      expect(achievementDefinitionMap.get(def.code)).toBe(def);
    }
  });
});

describe("getAchievementCountBadgeValue", () => {
  it("returns 0 for once-only achievements including streaks and all-time ranks", () => {
    for (const code of [
      "first_sync",
      "sessions_1",
      "streak_3",
      "streak_7",
      "streak_14",
      "streak_30",
      "leaderboard_all_time_top100",
      "leaderboard_all_time_top10",
      "leaderboard_all_time_first",
    ] as const) {
      expect(getAchievementRepeatRule(code).mode).toBe("once");
      expect(getAchievementCountBadgeValue(code, 5)).toBe(0);
    }
  });

  it("returns 0 for a repeatable achievement with awardCount <= 1", () => {
    expect(getAchievementCountBadgeValue("tokens_100k", 1)).toBe(0);
    expect(getAchievementCountBadgeValue("leaderboard_day_top50", 1)).toBe(0);
    expect(getAchievementCountBadgeValue("spend_usd_100", 0)).toBe(0);
  });

  it("returns awardCount for all external and threshold_step achievements when awardCount > 1", () => {
    expect(repeatableAchievementCodes.size).toBe(28);
    expect(getAchievementCountBadgeValue("leaderboard_day_top50", 4)).toBe(4);
    expect(getAchievementCountBadgeValue("leaderboard_week_top50", 3)).toBe(3);
    expect(getAchievementCountBadgeValue("leaderboard_month_top50", 2)).toBe(2);
    expect(getAchievementCountBadgeValue("tokens_100k", 5)).toBe(5);
    expect(getAchievementCountBadgeValue("sessions_200", 7)).toBe(7);
    expect(getAchievementCountBadgeValue("spend_usd_100", 9)).toBe(9);
    expect(getAchievementCountBadgeValue("active_hours_10", 6)).toBe(6);
    expect(getAchievementCountBadgeValue("active_days_7", 8)).toBe(8);

    for (const def of achievementDefinitions) {
      const repeatable = getAchievementRepeatRule(def.code).mode !== "once";
      expect(repeatableAchievementCodes.has(def.code)).toBe(repeatable);
      expect(getAchievementCountBadgeValue(def.code, 3)).toBe(
        repeatable ? 3 : 0,
      );
    }
  });
});

describe("tier points mapping", () => {
  it("assigns correct points per tier", () => {
    const bronze = achievementDefinitions.find((d) => d.code === "first_sync");
    const silver = achievementDefinitions.find((d) => d.code === "streak_7");
    const gold = achievementDefinitions.find((d) => d.code === "streak_14");
    const special = achievementDefinitions.find(
      (d) => d.code === "active_days_365",
    );

    expect(bronze?.points).toBe(10);
    expect(silver?.points).toBe(20);
    expect(gold?.points).toBe(40);
    expect(special?.points).toBe(60);
  });
});
