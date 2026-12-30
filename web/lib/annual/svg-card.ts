import type { AppLocale } from "@/lib/i18n";
import {
  formatDuration,
  formatPercentage,
  formatTokenCount,
  formatUsdAmount,
} from "@/lib/usage/format";
import type {
  AnnualCardTheme,
  AnnualChronotypeId,
  AnnualPersonaId,
  AnnualSummaryData,
} from "./types";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const CARD_WIDTH = 1200;
const CARD_HEIGHT = 630;
const FONT_FAMILY =
  "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', monospace";

// biome-ignore lint/suspicious/noControlCharactersInRegex: XML 1.0 forbids these C0 control characters
const XML_ILLEGAL_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;

interface ThemePalette {
  bgStart: string;
  bgMid: string;
  bgEnd: string;
  glowPrimary: string;
  glowSecondary: string;
  surface: string;
  surfaceBorder: string;
  accent: string;
  accentSoft: string;
  accentText: string;
  secondaryAccent: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  barInactive: string;
  barActive: string;
  barPeak: string;
  divider: string;
}

const THEME_PALETTES: Record<AnnualCardTheme, ThemePalette> = {
  newyear: {
    bgStart: "#18080b",
    bgMid: "#2c0d14",
    bgEnd: "#120609",
    glowPrimary: "#f5c469",
    glowSecondary: "#e11d48",
    surface: "rgba(255, 244, 214, 0.055)",
    surfaceBorder: "rgba(245, 196, 105, 0.24)",
    accent: "#f5c469",
    accentSoft: "rgba(245, 196, 105, 0.16)",
    accentText: "#fde68a",
    secondaryAccent: "#fb7185",
    textPrimary: "#fef9ef",
    textSecondary: "#e7d5be",
    textMuted: "#b99d83",
    barInactive: "rgba(245, 196, 105, 0.16)",
    barActive: "rgba(245, 196, 105, 0.52)",
    barPeak: "#f5c469",
    divider: "rgba(245, 196, 105, 0.2)",
  },
  obsidian: {
    bgStart: "#09090b",
    bgMid: "#141418",
    bgEnd: "#09090b",
    glowPrimary: "#34d399",
    glowSecondary: "#10b981",
    surface: "rgba(255, 255, 255, 0.04)",
    surfaceBorder: "rgba(255, 255, 255, 0.12)",
    accent: "#34d399",
    accentSoft: "rgba(52, 211, 153, 0.14)",
    accentText: "#6ee7b7",
    secondaryAccent: "#38bdf8",
    textPrimary: "#fafafa",
    textSecondary: "#d4d4d8",
    textMuted: "#8b8b96",
    barInactive: "rgba(255, 255, 255, 0.1)",
    barActive: "rgba(52, 211, 153, 0.45)",
    barPeak: "#34d399",
    divider: "rgba(255, 255, 255, 0.1)",
  },
  aurora: {
    bgStart: "#04131d",
    bgMid: "#0a2235",
    bgEnd: "#0f1431",
    glowPrimary: "#2dd4bf",
    glowSecondary: "#818cf8",
    surface: "rgba(255, 255, 255, 0.05)",
    surfaceBorder: "rgba(45, 212, 191, 0.22)",
    accent: "#2dd4bf",
    accentSoft: "rgba(45, 212, 191, 0.15)",
    accentText: "#5eead4",
    secondaryAccent: "#a5b4fc",
    textPrimary: "#f0fdfa",
    textSecondary: "#cbd5e1",
    textMuted: "#7fa0b5",
    barInactive: "rgba(148, 163, 184, 0.16)",
    barActive: "rgba(45, 212, 191, 0.48)",
    barPeak: "#2dd4bf",
    divider: "rgba(45, 212, 191, 0.18)",
  },
  indigo: {
    bgStart: "#0b0d26",
    bgMid: "#191c4a",
    bgEnd: "#0e102e",
    glowPrimary: "#818cf8",
    glowSecondary: "#f59e0b",
    surface: "rgba(255, 255, 255, 0.05)",
    surfaceBorder: "rgba(165, 180, 252, 0.22)",
    accent: "#a5b4fc",
    accentSoft: "rgba(165, 180, 252, 0.16)",
    accentText: "#c7d2fe",
    secondaryAccent: "#fbbf24",
    textPrimary: "#eef2ff",
    textSecondary: "#cbd5e1",
    textMuted: "#8d96c4",
    barInactive: "rgba(165, 180, 252, 0.14)",
    barActive: "rgba(165, 180, 252, 0.48)",
    barPeak: "#fbbf24",
    divider: "rgba(165, 180, 252, 0.18)",
  },
  paper: {
    bgStart: "#f7f3ea",
    bgMid: "#f2ece0",
    bgEnd: "#eae2d3",
    glowPrimary: "#c2410c",
    glowSecondary: "#b45309",
    surface: "rgba(24, 24, 27, 0.035)",
    surfaceBorder: "rgba(24, 24, 27, 0.14)",
    accent: "#c2410c",
    accentSoft: "rgba(194, 65, 12, 0.1)",
    accentText: "#9a3412",
    secondaryAccent: "#0f766e",
    textPrimary: "#18181b",
    textSecondary: "#3f3f46",
    textMuted: "#71717a",
    barInactive: "rgba(24, 24, 27, 0.1)",
    barActive: "rgba(194, 65, 12, 0.42)",
    barPeak: "#c2410c",
    divider: "rgba(24, 24, 27, 0.12)",
  },
};

interface CardCopy {
  eyebrow: (year: number) => string;
  totalTokens: string;
  activeDays: string;
  longestStreak: string;
  sessions: string;
  estCost: string;
  activeTime: string;
  cacheHit: string;
  monthlyPulse: string;
  peakMonthPrefix: string;
  topModel: string;
  topTool: string;
  codingRhythm: string;
  peakHourPrefix: string;
  daysSuffix: string;
  rankTop: (pct: number) => string;
  inProgress: string;
  fullYear: string;
  arenaLevel: (level: number) => string;
  achievementsCount: (count: number, year: number) => string;
  months: readonly string[];
  personas: Record<AnnualPersonaId, string>;
  chronotypes: Record<AnnualChronotypeId, string>;
}

const CARD_COPY: Record<AppLocale, CardCopy> = {
  en: {
    eyebrow: (year) => `TOKENARENA · ${year} ANNUAL SUMMARY`,
    totalTokens: "TOTAL TOKENS",
    activeDays: "ACTIVE DAYS",
    longestStreak: "LONGEST STREAK",
    sessions: "SESSIONS",
    estCost: "EST. COST",
    activeTime: "Active",
    cacheHit: "Cache Hit",
    monthlyPulse: "MONTHLY PULSE",
    peakMonthPrefix: "PEAK",
    topModel: "TOP MODEL",
    topTool: "TOP TOOL",
    codingRhythm: "CODING RHYTHM",
    peakHourPrefix: "Peak",
    daysSuffix: "d",
    rankTop: (pct) => `TOP ${pct}%`,
    inProgress: "YEAR IN PROGRESS",
    fullYear: "FULL YEAR ARCHIVE",
    arenaLevel: (level) => `ARENA LV.${level}`,
    achievementsCount: (count, year) => `${count} ACHIEVEMENTS IN ${year}`,
    months: ["J", "F", "M", "A", "M", "J", "J", "A", "S", "O", "N", "D"],
    personas: {
      deep_thinker: "Deep Thinker",
      cache_alchemist: "Cache Alchemist",
      night_voyager: "Night Voyager",
      polyglot_conductor: "Polyglot Conductor",
      marathon_builder: "Marathon Builder",
      token_pioneer: "Token Pioneer",
    },
    chronotypes: {
      early_bird: "Early Bird",
      day_architect: "Day Architect",
      evening_sprinter: "Evening Sprinter",
      night_owl: "Night Owl",
    },
  },
  zh: {
    eyebrow: (year) => `TOKENARENA · ${year} 年度总结`,
    totalTokens: "年度总 TOKEN",
    activeDays: "活跃天数",
    longestStreak: "最长连续",
    sessions: "总会话数",
    estCost: "估算费用",
    activeTime: "活跃时长",
    cacheHit: "缓存命中",
    monthlyPulse: "月度趋势",
    peakMonthPrefix: "峰值",
    topModel: "主力模型",
    topTool: "主力工具",
    codingRhythm: "编码节律",
    peakHourPrefix: "高峰",
    daysSuffix: "天",
    rankTop: (pct) => `全球前 ${pct}%`,
    inProgress: "年度进行中",
    fullYear: "完整年度档案",
    arenaLevel: (level) => `竞技场 LV.${level}`,
    achievementsCount: (count, year) => `${year} 年解锁 ${count} 项成就`,
    months: [
      "1月",
      "2月",
      "3月",
      "4月",
      "5月",
      "6月",
      "7月",
      "8月",
      "9月",
      "10月",
      "11月",
      "12月",
    ],
    personas: {
      deep_thinker: "深度思考者",
      cache_alchemist: "缓存炼金师",
      night_voyager: "深夜航行者",
      polyglot_conductor: "多模指挥家",
      marathon_builder: "耐力建造者",
      token_pioneer: "Token 先驱",
    },
    chronotypes: {
      early_bird: "早起鸟",
      day_architect: "白日架构师",
      evening_sprinter: "傍晚冲刺手",
      night_owl: "夜猫子",
    },
  },
};

export function escapeXml(value: string): string {
  return value
    .replace(XML_ILLEGAL_CONTROL_CHARS, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, Math.max(1, maxChars - 1))}…`;
}

function formatMonthTag(month: number, locale: AppLocale): string {
  const names =
    locale === "zh"
      ? [
          "1月",
          "2月",
          "3月",
          "4月",
          "5月",
          "6月",
          "7月",
          "8月",
          "9月",
          "10月",
          "11月",
          "12月",
        ]
      : [
          "Jan",
          "Feb",
          "Mar",
          "Apr",
          "May",
          "Jun",
          "Jul",
          "Aug",
          "Sep",
          "Oct",
          "Nov",
          "Dec",
        ];

  return names[month - 1] ?? `${month}`;
}

function formatPeakHourLabel(hour: number | null): string {
  if (hour === null || hour < 0 || hour > 23) {
    return "—";
  }
  return `${String(hour).padStart(2, "0")}:00`;
}

export function renderAnnualSummarySvg(
  summary: AnnualSummaryData,
  options: {
    locale: AppLocale;
    theme?: AnnualCardTheme;
    hideCost?: boolean;
  },
): string {
  const locale: AppLocale = options.locale === "zh" ? "zh" : "en";
  const themeKey: AnnualCardTheme = options.theme ?? "newyear";
  const palette = THEME_PALETTES[themeKey] ?? THEME_PALETTES.newyear;
  const copy = CARD_COPY[locale];
  const hideCost = Boolean(options.hideCost);

  const heroTokens = formatTokenCount(summary.totals.totalTokens, locale);
  const activeTimeText = formatDuration(summary.totals.totalActiveSeconds, {
    compact: true,
  });
  const cacheHitText = formatPercentage(summary.totals.cacheHitRate, locale);
  const showCost = !hideCost && summary.totals.estimatedCostUsd !== null;
  const costText =
    showCost && summary.totals.estimatedCostUsd !== null
      ? formatUsdAmount(summary.totals.estimatedCostUsd, locale, {
          compact: true,
        })
      : null;

  const personaLabel =
    copy.personas[summary.persona] ?? copy.personas.token_pioneer;
  const chronotypeLabel =
    copy.chronotypes[summary.rhythm.chronotype] ??
    copy.chronotypes.day_architect;

  const rankBadgeText =
    summary.ranking.globalRank !== null
      ? summary.ranking.topPercentile !== null
        ? `#${summary.ranking.globalRank} · ${copy.rankTop(summary.ranking.topPercentile)}`
        : `#${summary.ranking.globalRank}`
      : null;

  const userHandle = `@${summary.user.username}`;
  const trimmedName = summary.user.name?.trim() ?? "";
  const displayName =
    trimmedName &&
    trimmedName.toLowerCase() !== summary.user.username.toLowerCase()
      ? truncateText(trimmedName, 24)
      : null;

  // Third KPI tile shows Estimated Cost when available and visible, otherwise Sessions.
  const thirdTileLabel = costText ? copy.estCost : copy.sessions;
  const thirdTileValue = costText
    ? costText
    : summary.totals.totalSessions.toLocaleString("en-US");

  const topModelItem = summary.topModels[0] ?? null;
  const topToolItem = summary.topTools[0] ?? null;

  const topModelValue = topModelItem
    ? truncateText(topModelItem.model, 24)
    : "—";
  const topModelShare = topModelItem
    ? formatPercentage(topModelItem.share, locale)
    : "";

  const topToolValue = topToolItem ? truncateText(topToolItem.label, 24) : "—";
  const topToolShare = topToolItem
    ? formatPercentage(topToolItem.share, locale)
    : "";

  const rhythmDetail =
    summary.rhythm.peakHour !== null
      ? `${chronotypeLabel} · ${copy.peakHourPrefix} ${formatPeakHourLabel(summary.rhythm.peakHour)}`
      : chronotypeLabel;

  // Build 12-month bar chart geometry inside left panel (x=64..604, y=296..522)
  const monthlyItems =
    summary.monthly.length === 12
      ? summary.monthly
      : Array.from({ length: 12 }, (_, idx) => ({
          month: idx + 1,
          totalTokens: 0,
          activeDays: 0,
          activeSeconds: 0,
          estimatedCostUsd: null,
        }));
  const maxMonthTokens = Math.max(
    0,
    ...monthlyItems.map((item) => item.totalTokens),
  );
  const peakMonthNumber = summary.peakMonth?.month ?? null;
  const chartBaseY = 482;
  const chartMaxHeight = 112;
  const barWidth = 26;
  const barGap = 14;
  const chartStartX = 96;

  const monthlyBars = monthlyItems
    .map((item, index) => {
      const x = chartStartX + index * (barWidth + barGap);
      const ratio = maxMonthTokens > 0 ? item.totalTokens / maxMonthTokens : 0;
      const height =
        item.totalTokens > 0
          ? Math.max(8, Math.round(ratio * chartMaxHeight))
          : 4;
      const y = chartBaseY - height;
      const isPeak = peakMonthNumber === item.month && item.totalTokens > 0;
      const fill =
        item.totalTokens <= 0
          ? palette.barInactive
          : isPeak
            ? palette.barPeak
            : palette.barActive;
      const monthLabel = copy.months[index] ?? String(item.month);

      return `<rect x="${x}" y="${y}" width="${barWidth}" height="${height}" rx="2" fill="${fill}"/>
      <text x="${x + barWidth / 2}" y="504" text-anchor="middle" fill="${isPeak ? palette.accentText : palette.textMuted}" font-size="11" font-weight="${isPeak ? "700" : "500"}" font-family="${FONT_FAMILY}">${escapeXml(monthLabel)}</text>`;
    })
    .join("\n      ");

  const peakMonthAnnotation = summary.peakMonth
    ? `${copy.peakMonthPrefix}: ${formatMonthTag(summary.peakMonth.month, locale)} · ${formatTokenCount(summary.peakMonth.totalTokens, locale)}`
    : "—";

  const statusText = summary.isYearInProgress ? copy.inProgress : copy.fullYear;
  const arenaLine = `${copy.arenaLevel(summary.arena.level)} · ${copy.achievementsCount(summary.arena.achievementsUnlockedInYear, summary.year)}`;

  const ariaLabel = `${summary.year} TokenArena Annual Summary for ${userHandle}: ${heroTokens} tokens`;

  // Estimate pill widths safely so badges never collide
  const personaPillWidth = Math.min(
    260,
    Math.max(150, personaLabel.length * 14 + 44),
  );
  const personaPillX = 1136 - personaPillWidth;
  const rankPillWidth = rankBadgeText
    ? Math.min(250, Math.max(132, rankBadgeText.length * 10 + 36))
    : 0;
  const rankPillX = personaPillX - rankPillWidth - 12;

  const newYearOrnament =
    themeKey === "newyear"
      ? `<g opacity="0.22">
      <circle cx="1095" cy="90" r="110" stroke="${palette.accent}" stroke-width="1" stroke-dasharray="4 6"/>
      <circle cx="1095" cy="90" r="72" stroke="${palette.secondaryAccent}" stroke-width="1"/>
      <path d="M1095 46 L1101 84 L1139 90 L1101 96 L1095 134 L1089 96 L1051 90 L1089 84 Z" fill="${palette.accent}"/>
    </g>`
      : "";

  const subtitleParts = [
    `${copy.activeTime} ${activeTimeText}`,
    `${copy.cacheHit} ${cacheHitText}`,
  ];
  const heroSubtitle = subtitleParts.join("  ·  ");

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="${SVG_NAMESPACE}" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}" fill="none" role="img" aria-label="${escapeXml(ariaLabel)}">
  <defs>
    <linearGradient id="annual-bg" x1="0" y1="0" x2="${CARD_WIDTH}" y2="${CARD_HEIGHT}" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="${palette.bgStart}"/>
      <stop offset="52%" stop-color="${palette.bgMid}"/>
      <stop offset="100%" stop-color="${palette.bgEnd}"/>
    </linearGradient>
    <radialGradient id="annual-glow-a" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(1060 95) rotate(135) scale(460 320)">
      <stop offset="0%" stop-color="${palette.glowPrimary}" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="${palette.glowPrimary}" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="annual-glow-b" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(160 560) rotate(-25) scale(420 260)">
      <stop offset="0%" stop-color="${palette.glowSecondary}" stop-opacity="0.16"/>
      <stop offset="100%" stop-color="${palette.glowSecondary}" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="url(#annual-bg)"/>
  <rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="url(#annual-glow-a)"/>
  <rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="url(#annual-glow-b)"/>
  ${newYearOrnament}

  <!-- Outer structural frame -->
  <rect x="28" y="28" width="1144" height="574" stroke="${palette.surfaceBorder}" stroke-width="1.25"/>
  <rect x="28" y="28" width="1144" height="4" fill="${palette.accent}"/>

  <!-- Header row -->
  <text x="64" y="76" fill="${palette.accentText}" font-size="13" font-weight="700" letter-spacing="2.2" font-family="${FONT_FAMILY}">${escapeXml(copy.eyebrow(summary.year))}</text>
  <text x="64" y="108" fill="${palette.textPrimary}" font-size="24" font-weight="700" font-family="${FONT_FAMILY}">${escapeXml(truncateText(userHandle, 30))}</text>
  ${
    displayName
      ? `<text x="${64 + Math.min(30, userHandle.length) * 14.5 + 16}" y="106" fill="${palette.textMuted}" font-size="16" font-weight="500" font-family="${FONT_FAMILY}">${escapeXml(displayName)}</text>`
      : ""
  }

  <!-- Badges -->
  ${
    rankBadgeText
      ? `<rect x="${rankPillX}" y="62" width="${rankPillWidth}" height="34" fill="${palette.surface}" stroke="${palette.surfaceBorder}" stroke-width="1"/>
  <text x="${rankPillX + rankPillWidth / 2}" y="84" text-anchor="middle" fill="${palette.textPrimary}" font-size="13" font-weight="700" letter-spacing="0.8" font-family="${FONT_FAMILY}">${escapeXml(rankBadgeText)}</text>`
      : ""
  }
  <rect x="${personaPillX}" y="62" width="${personaPillWidth}" height="34" fill="${palette.accentSoft}" stroke="${palette.accent}" stroke-width="1"/>
  <text x="${personaPillX + personaPillWidth / 2}" y="84" text-anchor="middle" fill="${palette.accentText}" font-size="13" font-weight="700" letter-spacing="0.6" font-family="${FONT_FAMILY}">${escapeXml(personaLabel)}</text>

  <line x1="64" y1="128" x2="1136" y2="128" stroke="${palette.divider}" stroke-width="1"/>

  <!-- Hero token stat -->
  <text x="64" y="162" fill="${palette.textMuted}" font-size="12" font-weight="700" letter-spacing="2" font-family="${FONT_FAMILY}">${escapeXml(copy.totalTokens)}</text>
  <text x="64" y="236" fill="${palette.textPrimary}" font-size="76" font-weight="800" letter-spacing="-2" font-family="${FONT_FAMILY}">${escapeXml(heroTokens)}</text>
  <text x="64" y="268" fill="${palette.textSecondary}" font-size="15" font-weight="500" font-family="${FONT_FAMILY}">${escapeXml(heroSubtitle)}</text>

  <!-- Right 3 KPI tiles -->
  <rect x="592" y="150" width="170" height="118" fill="${palette.surface}" stroke="${palette.surfaceBorder}" stroke-width="1"/>
  <text x="612" y="180" fill="${palette.textMuted}" font-size="11" font-weight="700" letter-spacing="1.4" font-family="${FONT_FAMILY}">${escapeXml(copy.activeDays)}</text>
  <text x="612" y="226" fill="${palette.textPrimary}" font-size="34" font-weight="700" font-family="${FONT_FAMILY}">${escapeXml(String(summary.totals.activeDays))}</text>
  <text x="612" y="250" fill="${palette.textMuted}" font-size="12" font-family="${FONT_FAMILY}">${escapeXml(`/ ${summary.elapsedDays}${copy.daysSuffix}`)}</text>

  <rect x="778" y="150" width="170" height="118" fill="${palette.surface}" stroke="${palette.surfaceBorder}" stroke-width="1"/>
  <text x="798" y="180" fill="${palette.textMuted}" font-size="11" font-weight="700" letter-spacing="1.4" font-family="${FONT_FAMILY}">${escapeXml(copy.longestStreak)}</text>
  <text x="798" y="226" fill="${palette.accentText}" font-size="34" font-weight="700" font-family="${FONT_FAMILY}">${escapeXml(`${summary.streaks.longestStreak}${copy.daysSuffix}`)}</text>
  <text x="798" y="250" fill="${palette.textMuted}" font-size="12" font-family="${FONT_FAMILY}">${escapeXml(summary.streaks.longestStreakEnd ?? "—")}</text>

  <rect x="964" y="150" width="172" height="118" fill="${palette.surface}" stroke="${palette.surfaceBorder}" stroke-width="1"/>
  <text x="984" y="180" fill="${palette.textMuted}" font-size="11" font-weight="700" letter-spacing="1.4" font-family="${FONT_FAMILY}">${escapeXml(thirdTileLabel)}</text>
  <text x="984" y="226" fill="${palette.textPrimary}" font-size="32" font-weight="700" font-family="${FONT_FAMILY}">${escapeXml(truncateText(thirdTileValue, 9))}</text>
  <text x="984" y="250" fill="${palette.textMuted}" font-size="12" font-family="${FONT_FAMILY}">${escapeXml(`${summary.distinctModelCount}M · ${summary.distinctToolCount}T`)}</text>

  <!-- Lower Left: 12-Month Sparkline -->
  <rect x="64" y="294" width="536" height="232" fill="${palette.surface}" stroke="${palette.surfaceBorder}" stroke-width="1"/>
  <text x="88" y="328" fill="${palette.textMuted}" font-size="12" font-weight="700" letter-spacing="1.6" font-family="${FONT_FAMILY}">${escapeXml(copy.monthlyPulse)}</text>
  <text x="576" y="328" text-anchor="end" fill="${palette.accentText}" font-size="12" font-weight="600" font-family="${FONT_FAMILY}">${escapeXml(peakMonthAnnotation)}</text>
  <line x1="88" y1="483" x2="576" y2="483" stroke="${palette.divider}" stroke-width="1"/>
      ${monthlyBars}

  <!-- Lower Right: Top Model, Top Tool, Rhythm -->
  <rect x="620" y="294" width="516" height="232" fill="${palette.surface}" stroke="${palette.surfaceBorder}" stroke-width="1"/>

  <text x="646" y="328" fill="${palette.textMuted}" font-size="11" font-weight="700" letter-spacing="1.5" font-family="${FONT_FAMILY}">${escapeXml(copy.topModel)}</text>
  <text x="646" y="358" fill="${palette.textPrimary}" font-size="22" font-weight="700" font-family="${FONT_FAMILY}">${escapeXml(topModelValue)}</text>
  ${
    topModelShare
      ? `<text x="1110" y="358" text-anchor="end" fill="${palette.accentText}" font-size="16" font-weight="700" font-family="${FONT_FAMILY}">${escapeXml(topModelShare)}</text>`
      : ""
  }

  <line x1="646" y1="376" x2="1110" y2="376" stroke="${palette.divider}" stroke-width="1"/>

  <text x="646" y="404" fill="${palette.textMuted}" font-size="11" font-weight="700" letter-spacing="1.5" font-family="${FONT_FAMILY}">${escapeXml(copy.topTool)}</text>
  <text x="646" y="434" fill="${palette.textPrimary}" font-size="22" font-weight="700" font-family="${FONT_FAMILY}">${escapeXml(topToolValue)}</text>
  ${
    topToolShare
      ? `<text x="1110" y="434" text-anchor="end" fill="${palette.secondaryAccent}" font-size="16" font-weight="700" font-family="${FONT_FAMILY}">${escapeXml(topToolShare)}</text>`
      : ""
  }

  <line x1="646" y1="452" x2="1110" y2="452" stroke="${palette.divider}" stroke-width="1"/>

  <text x="646" y="480" fill="${palette.textMuted}" font-size="11" font-weight="700" letter-spacing="1.5" font-family="${FONT_FAMILY}">${escapeXml(copy.codingRhythm)}</text>
  <text x="646" y="508" fill="${palette.textSecondary}" font-size="17" font-weight="600" font-family="${FONT_FAMILY}">${escapeXml(truncateText(rhythmDetail, 34))}</text>

  <!-- Footer -->
  <line x1="64" y1="548" x2="1136" y2="548" stroke="${palette.divider}" stroke-width="1"/>
  <text x="64" y="578" fill="${palette.textMuted}" font-size="12" font-weight="700" letter-spacing="1.6" font-family="${FONT_FAMILY}">${escapeXml(`TOKENARENA · ${statusText}`)}</text>
  <text x="1136" y="578" text-anchor="end" fill="${palette.textSecondary}" font-size="12" font-weight="600" letter-spacing="1" font-family="${FONT_FAMILY}">${escapeXml(arenaLine)}</text>
</svg>`;
}
