export const ANNUAL_CARD_THEMES = [
  "newyear",
  "obsidian",
  "aurora",
  "indigo",
  "paper",
] as const;

export type AnnualCardTheme = (typeof ANNUAL_CARD_THEMES)[number];

export const ANNUAL_CARD_TEMPLATES = [
  "poster",
  "spotlight",
  "receipt",
  "persona",
] as const;

export type AnnualCardTemplate = (typeof ANNUAL_CARD_TEMPLATES)[number];

export const ANNUAL_PERSONAS = [
  "deep_thinker",
  "cache_alchemist",
  "night_voyager",
  "polyglot_conductor",
  "marathon_builder",
  "token_pioneer",
] as const;

export type AnnualPersonaId = (typeof ANNUAL_PERSONAS)[number];

export const ANNUAL_CHRONOTYPES = [
  "early_bird",
  "day_architect",
  "evening_sprinter",
  "night_owl",
] as const;

export type AnnualChronotypeId = (typeof ANNUAL_CHRONOTYPES)[number];

type AnnualAchievementTier = "bronze" | "silver" | "gold" | "special";

export type AnnualHeatmapLevel = 0 | 1 | 2 | 3 | 4;

interface AnnualSummaryUser {
  id: string;
  username: string;
  name: string | null;
  image: string | null;
  bio: string | null;
  publicProfileEnabled: boolean;
}

export interface AnnualSummaryTotals {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  estimatedCostUsd: number | null;
  activeDays: number;
  activeRatio: number;
  totalActiveSeconds: number;
  totalSessions: number;
  totalMessages: number;
  totalUserMessages: number;
  cacheHitRate: number;
  reasoningShare: number;
  outputShare: number;
}

export interface AnnualSummaryStreaks {
  longestStreak: number;
  longestStreakStart: string | null;
  longestStreakEnd: string | null;
  currentStreak: number;
  firstActiveDate: string | null;
  lastActiveDate: string | null;
}

export interface AnnualSummaryPeakDay {
  date: string;
  totalTokens: number;
  activeSeconds: number;
  sessions: number;
}

export interface AnnualSummaryPeakMonth {
  month: number;
  totalTokens: number;
  activeDays: number;
}

export interface AnnualSummaryMonthItem {
  month: number;
  totalTokens: number;
  activeDays: number;
  activeSeconds: number;
  estimatedCostUsd: number | null;
}

export interface AnnualSummaryHeatmapDay {
  date: string;
  totalTokens: number;
  level: AnnualHeatmapLevel;
}

export interface AnnualSummaryModelItem {
  model: string;
  source: string;
  totalTokens: number;
  share: number;
  estimatedCostUsd: number | null;
}

export interface AnnualSummaryToolItem {
  source: string;
  label: string;
  totalTokens: number;
  share: number;
  estimatedCostUsd: number | null;
}

export interface AnnualSummaryHourlyBucket {
  hour: number;
  totalTokens: number;
}

export interface AnnualSummaryRhythm {
  hourly: AnnualSummaryHourlyBucket[];
  peakHour: number | null;
  chronotype: AnnualChronotypeId;
  weekendShare: number;
}

interface AnnualSummaryRanking {
  globalRank: number | null;
  totalRankedUsers: number;
  topPercentile: number | null;
}

export interface AnnualSummaryHighlightedAchievement {
  code: string;
  tier: AnnualAchievementTier;
  iconKey: string;
  awardedAt: string;
}

interface AnnualSummaryArena {
  level: number;
  totalScore: number;
  achievementsUnlockedInYear: number;
  highlightedAchievements: AnnualSummaryHighlightedAchievement[];
}

export interface AnnualSummaryComparisons {
  novelEquivalents: number;
  codeLinesEstimated: number;
  cacheSavedTokens: number;
}

export interface AnnualSummaryWindow {
  year: number;
  startUtc: Date;
  endUtcExclusive: Date;
  startDateKey: string;
  endDateKey: string;
  isYearInProgress: boolean;
  totalDaysInYear: number;
  elapsedDays: number;
}

export interface AnnualSummaryData {
  year: number;
  generatedAt: string;
  isYearInProgress: boolean;
  totalDaysInYear: number;
  elapsedDays: number;
  availableYears: number[];
  hasData: boolean;
  user: AnnualSummaryUser;
  totals: AnnualSummaryTotals;
  streaks: AnnualSummaryStreaks;
  peakDay: AnnualSummaryPeakDay | null;
  peakMonth: AnnualSummaryPeakMonth | null;
  monthly: AnnualSummaryMonthItem[];
  heatmap: AnnualSummaryHeatmapDay[];
  topModels: AnnualSummaryModelItem[];
  topTools: AnnualSummaryToolItem[];
  distinctModelCount: number;
  distinctToolCount: number;
  rhythm: AnnualSummaryRhythm;
  ranking: AnnualSummaryRanking;
  arena: AnnualSummaryArena;
  persona: AnnualPersonaId;
  comparisons: AnnualSummaryComparisons;
}
