import type { AchievementIconKey } from "@/lib/achievements/types";
import { ANNUAL_CARD_THEMES, type AnnualCardTheme } from "@/lib/annual/types";

export interface AnnualThemePalette {
  id: AnnualCardTheme;
  isLight: boolean;
  backgroundFrom: string;
  backgroundMid: string;
  backgroundTo: string;
  exportBg: string;
  glowPrimary: string;
  glowSecondary: string;
  gridLine: string;
  accent: string;
  accentSecondary: string;
  accentSoft: string;
  accentBorder: string;
  surface: string;
  surfaceStrong: string;
  border: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  badgeBg: string;
  badgeText: string;
  swatchGradient: string;
  heatmapLevels: readonly [string, string, string, string, string];
  compositionColors: {
    input: string;
    output: string;
    reasoning: string;
    cached: string;
    cacheCreation: string;
  };
}

const ANNUAL_THEME_PALETTES: Record<AnnualCardTheme, AnnualThemePalette> = {
  newyear: {
    id: "newyear",
    isLight: false,
    backgroundFrom: "#190608",
    backgroundMid: "#3b0c12",
    backgroundTo: "#110406",
    exportBg: "#190608",
    glowPrimary: "rgba(220, 38, 38, 0.36)",
    glowSecondary: "rgba(245, 196, 81, 0.24)",
    gridLine: "rgba(245, 196, 81, 0.08)",
    accent: "#f5c451",
    accentSecondary: "#f87171",
    accentSoft: "rgba(245, 196, 81, 0.16)",
    accentBorder: "rgba(245, 196, 81, 0.34)",
    surface: "rgba(255, 248, 236, 0.06)",
    surfaceStrong: "rgba(18, 4, 6, 0.44)",
    border: "rgba(245, 196, 81, 0.20)",
    textPrimary: "#fff8ec",
    textSecondary: "rgba(255, 248, 236, 0.80)",
    textMuted: "rgba(255, 248, 236, 0.58)",
    badgeBg: "rgba(245, 196, 81, 0.16)",
    badgeText: "#fde68a",
    swatchGradient:
      "linear-gradient(135deg, #991b1b 0%, #dc2626 52%, #f5c451 100%)",
    heatmapLevels: [
      "rgba(255, 248, 236, 0.08)",
      "#7f1d1d",
      "#b91c1c",
      "#ea580c",
      "#f5c451",
    ],
    compositionColors: {
      input: "#f5c451",
      output: "#fb7185",
      reasoning: "#f97316",
      cached: "#34d399",
      cacheCreation: "#38bdf8",
    },
  },
  obsidian: {
    id: "obsidian",
    isLight: false,
    backgroundFrom: "#09090b",
    backgroundMid: "#18181b",
    backgroundTo: "#0c0a09",
    exportBg: "#09090b",
    glowPrimary: "rgba(229, 193, 88, 0.24)",
    glowSecondary: "rgba(161, 161, 170, 0.16)",
    gridLine: "rgba(255, 255, 255, 0.06)",
    accent: "#e5c158",
    accentSecondary: "#d4d4d8",
    accentSoft: "rgba(229, 193, 88, 0.15)",
    accentBorder: "rgba(229, 193, 88, 0.34)",
    surface: "rgba(255, 255, 255, 0.05)",
    surfaceStrong: "rgba(0, 0, 0, 0.38)",
    border: "rgba(255, 255, 255, 0.12)",
    textPrimary: "#fafafa",
    textSecondary: "rgba(250, 250, 250, 0.78)",
    textMuted: "rgba(212, 212, 216, 0.58)",
    badgeBg: "rgba(229, 193, 88, 0.14)",
    badgeText: "#f3d883",
    swatchGradient:
      "linear-gradient(135deg, #09090b 0%, #27272a 55%, #e5c158 100%)",
    heatmapLevels: [
      "rgba(255, 255, 255, 0.08)",
      "#42381c",
      "#786223",
      "#b59436",
      "#e5c158",
    ],
    compositionColors: {
      input: "#60a5fa",
      output: "#e5c158",
      reasoning: "#c084fc",
      cached: "#34d399",
      cacheCreation: "#22d3ee",
    },
  },
  aurora: {
    id: "aurora",
    isLight: false,
    backgroundFrom: "#04130f",
    backgroundMid: "#0a2a23",
    backgroundTo: "#040d0c",
    exportBg: "#04130f",
    glowPrimary: "rgba(16, 185, 129, 0.34)",
    glowSecondary: "rgba(45, 212, 191, 0.22)",
    gridLine: "rgba(52, 211, 153, 0.08)",
    accent: "#34d399",
    accentSecondary: "#2dd4bf",
    accentSoft: "rgba(52, 211, 153, 0.16)",
    accentBorder: "rgba(52, 211, 153, 0.34)",
    surface: "rgba(236, 253, 245, 0.05)",
    surfaceStrong: "rgba(2, 14, 11, 0.44)",
    border: "rgba(52, 211, 153, 0.20)",
    textPrimary: "#ecfdf5",
    textSecondary: "rgba(236, 253, 245, 0.80)",
    textMuted: "rgba(167, 243, 208, 0.60)",
    badgeBg: "rgba(52, 211, 153, 0.15)",
    badgeText: "#6ee7b7",
    swatchGradient:
      "linear-gradient(135deg, #064e3b 0%, #10b981 60%, #2dd4bf 100%)",
    heatmapLevels: [
      "rgba(236, 253, 245, 0.08)",
      "#064e3b",
      "#047857",
      "#10b981",
      "#6ee7b7",
    ],
    compositionColors: {
      input: "#38bdf8",
      output: "#fbbf24",
      reasoning: "#a78bfa",
      cached: "#34d399",
      cacheCreation: "#2dd4bf",
    },
  },
  indigo: {
    id: "indigo",
    isLight: false,
    backgroundFrom: "#0c0a24",
    backgroundMid: "#1e164c",
    backgroundTo: "#0b0c1e",
    exportBg: "#0c0a24",
    glowPrimary: "rgba(139, 92, 246, 0.38)",
    glowSecondary: "rgba(59, 130, 246, 0.26)",
    gridLine: "rgba(167, 139, 250, 0.08)",
    accent: "#a78bfa",
    accentSecondary: "#60a5fa",
    accentSoft: "rgba(167, 139, 250, 0.18)",
    accentBorder: "rgba(167, 139, 250, 0.36)",
    surface: "rgba(245, 243, 255, 0.06)",
    surfaceStrong: "rgba(10, 8, 28, 0.44)",
    border: "rgba(167, 139, 250, 0.22)",
    textPrimary: "#f5f3ff",
    textSecondary: "rgba(245, 243, 255, 0.80)",
    textMuted: "rgba(196, 181, 253, 0.62)",
    badgeBg: "rgba(167, 139, 250, 0.18)",
    badgeText: "#ddd6fe",
    swatchGradient:
      "linear-gradient(135deg, #1e1b4b 0%, #6d28d9 56%, #60a5fa 100%)",
    heatmapLevels: [
      "rgba(245, 243, 255, 0.08)",
      "#312e81",
      "#4f46e5",
      "#7c3aed",
      "#c4b5fd",
    ],
    compositionColors: {
      input: "#60a5fa",
      output: "#f472b6",
      reasoning: "#a78bfa",
      cached: "#34d399",
      cacheCreation: "#22d3ee",
    },
  },
  paper: {
    id: "paper",
    isLight: true,
    backgroundFrom: "#f5f1e6",
    backgroundMid: "#ede7d8",
    backgroundTo: "#f3eee2",
    exportBg: "#f5f1e6",
    glowPrimary: "rgba(194, 65, 12, 0.11)",
    glowSecondary: "rgba(180, 83, 9, 0.08)",
    gridLine: "rgba(24, 24, 27, 0.06)",
    accent: "#c2410c",
    accentSecondary: "#0f766e",
    accentSoft: "rgba(194, 65, 12, 0.10)",
    accentBorder: "rgba(194, 65, 12, 0.30)",
    surface: "rgba(24, 24, 27, 0.04)",
    surfaceStrong: "rgba(255, 255, 255, 0.62)",
    border: "rgba(24, 24, 27, 0.15)",
    textPrimary: "#141413",
    textSecondary: "#3f3f46",
    textMuted: "#63636c",
    badgeBg: "rgba(194, 65, 12, 0.10)",
    badgeText: "#9a3412",
    swatchGradient:
      "linear-gradient(135deg, #f5f1e6 0%, #e7dfd0 58%, #c2410c 100%)",
    heatmapLevels: [
      "rgba(24, 24, 27, 0.08)",
      "#fed7aa",
      "#fb923c",
      "#ea580c",
      "#9a3412",
    ],
    compositionColors: {
      input: "#2563eb",
      output: "#c2410c",
      reasoning: "#7c3aed",
      cached: "#0f766e",
      cacheCreation: "#0284c7",
    },
  },
};

export const ANNUAL_THEME_LIST: readonly AnnualThemePalette[] =
  ANNUAL_CARD_THEMES.map((theme) => ANNUAL_THEME_PALETTES[theme]);

export function getAnnualThemePalette(
  theme: AnnualCardTheme,
): AnnualThemePalette {
  return ANNUAL_THEME_PALETTES[theme] ?? ANNUAL_THEME_PALETTES.newyear;
}

export function buildAnnualCardBackground(palette: AnnualThemePalette): string {
  return [
    `radial-gradient(circle at 14% 12%, ${palette.glowPrimary}, transparent 42%)`,
    `radial-gradient(circle at 88% 8%, ${palette.glowSecondary}, transparent 36%)`,
    `linear-gradient(145deg, ${palette.backgroundFrom} 0%, ${palette.backgroundMid} 52%, ${palette.backgroundTo} 100%)`,
  ].join(", ");
}

const ACHIEVEMENT_ICON_KEY_SET: ReadonlySet<AchievementIconKey> = new Set([
  "rocket",
  "flame",
  "calendar-check",
  "coins",
  "messages-square",
  "clock",
  "brain",
  "database-zap",
  "focus",
  "orbit",
  "wrench",
  "folder-git",
  "monitor-smartphone",
  "user-plus",
  "heart-handshake",
  "users",
  "sparkles",
  "trophy",
  "target",
]);

export function resolveAchievementIconKey(raw: string): AchievementIconKey {
  return ACHIEVEMENT_ICON_KEY_SET.has(raw as AchievementIconKey)
    ? (raw as AchievementIconKey)
    : "sparkles";
}

export function formatTopPercentileValue(value: number): string {
  if (value <= 0) {
    return "0.1";
  }
  if (value < 10) {
    return String(Number(value.toFixed(1)));
  }
  return String(Math.round(value));
}

export function buildAnnualGridOverlayStyle(palette: AnnualThemePalette) {
  return {
    backgroundImage: `linear-gradient(${palette.gridLine} 1px, transparent 1px), linear-gradient(90deg, ${palette.gridLine} 1px, transparent 1px)`,
    backgroundSize: "36px 36px",
  } as const;
}
