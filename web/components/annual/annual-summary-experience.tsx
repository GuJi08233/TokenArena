"use client";

import {
  ArrowRight,
  Calendar,
  ExternalLink,
  LayoutGrid,
  Play,
  RefreshCw,
  Share2,
  Sparkles,
  Trophy,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";
import { useCallback, useMemo, useReducer } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Link, useRouter } from "@/i18n/navigation";
import type { AnnualCardTheme, AnnualSummaryData } from "@/lib/annual/types";
import type { AppLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { AnnualBentoGrid } from "./annual-bento-grid";
import { AnnualStoryDeck } from "./annual-story-deck";
import { ANNUAL_THEME_LIST } from "./annual-themes";

const AnnualShareStudio = dynamic(
  () => import("./annual-share-studio").then((mod) => mod.AnnualShareStudio),
  {
    ssr: false,
    loading: () => (
      <div className="min-h-[480px] w-full animate-pulse border border-border/60 bg-muted/40" />
    ),
  },
);

export type AnnualViewMode = "story" | "cards" | "share";

export interface AnnualSummaryExperienceProps {
  summary: AnnualSummaryData;
  isOwner: boolean;
  locale: AppLocale;
  appOrigin: string;
  initialTheme?: AnnualCardTheme;
}

interface ExperienceState {
  refreshed: { baseKey: string; data: AnnualSummaryData } | null;
  viewMode: AnnualViewMode;
  selectedTheme: AnnualCardTheme | null;
  isRegenerating: boolean;
  replayKey: number;
}

type ExperienceAction =
  | { type: "setViewMode"; viewMode: AnnualViewMode }
  | { type: "setTheme"; theme: AnnualCardTheme }
  | { type: "startRegenerate" }
  | {
      type: "finishRegenerateSuccess";
      baseKey: string;
      data: AnnualSummaryData;
    }
  | { type: "finishRegenerateError" };

const initialExperienceState: ExperienceState = {
  refreshed: null,
  viewMode: "story",
  selectedTheme: null,
  isRegenerating: false,
  replayKey: 0,
};

function experienceReducer(
  state: ExperienceState,
  action: ExperienceAction,
): ExperienceState {
  switch (action.type) {
    case "setViewMode":
      return { ...state, viewMode: action.viewMode };
    case "setTheme":
      return { ...state, selectedTheme: action.theme };
    case "startRegenerate":
      return { ...state, isRegenerating: true };
    case "finishRegenerateSuccess":
      return {
        ...state,
        isRegenerating: false,
        refreshed: { baseKey: action.baseKey, data: action.data },
        viewMode: "story",
        replayKey: state.replayKey + 1,
      };
    case "finishRegenerateError":
      return { ...state, isRegenerating: false };
  }
}

function AnnualEmptyState({
  summary,
  isOwner,
  selectableYears,
  onSelectYear,
}: {
  summary: AnnualSummaryData;
  isOwner: boolean;
  selectableYears: number[];
  onSelectYear: (yearValue: string) => void;
}) {
  const t = useTranslations("annual");

  return (
    <Card
      data-slot="annual-empty-state"
      className="border border-border/70 ring-0"
    >
      <CardContent className="flex flex-col items-center gap-5 px-6 py-12 text-center">
        <div className="flex size-12 items-center justify-center border border-border/70 bg-muted">
          <Sparkles
            className="size-5 text-muted-foreground"
            aria-hidden="true"
          />
        </div>

        <div className="max-w-lg space-y-2">
          <h2 className="text-xl font-semibold tracking-tight">
            {isOwner
              ? t("empty.ownerTitle", { year: summary.year })
              : t("empty.visitorTitle", {
                  username: summary.user.username,
                  year: summary.year,
                })}
          </h2>
          <p className="text-sm text-muted-foreground">
            {isOwner
              ? t("empty.ownerDescription", { year: summary.year })
              : t("empty.visitorDescription")}
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-2.5">
          {isOwner ? (
            <Button asChild size="sm">
              <Link href="/usage">
                <span>{t("empty.goToDashboard")}</span>
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
            </Button>
          ) : null}

          <Button asChild variant={isOwner ? "outline" : "default"} size="sm">
            <Link href="/leaderboard">
              <Trophy className="size-3.5" aria-hidden="true" />
              <span>{t("empty.exploreLeaderboard")}</span>
            </Link>
          </Button>
        </div>

        {selectableYears.length > 1 ? (
          <div className="space-y-2 pt-2">
            <p className="text-xs text-muted-foreground">
              {t("empty.switchYearHint")}
            </p>
            <div className="flex flex-wrap justify-center gap-1.5">
              {selectableYears.flatMap((yearOption) =>
                yearOption === summary.year
                  ? []
                  : [
                      <Button
                        key={`empty-year-${yearOption}`}
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => onSelectYear(String(yearOption))}
                      >
                        {yearOption}
                      </Button>,
                    ],
              )}
            </div>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function AnnualVisitorCta({ year }: { year: number }) {
  const t = useTranslations("annual");

  return (
    <section
      data-slot="annual-visitor-cta"
      aria-label={t("visitorCta.title", { year })}
      className="relative overflow-hidden border border-border/70 bg-card p-6 sm:p-8"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-0 w-1 bg-[linear-gradient(180deg,#dc2626_0%,#f59e0b_100%)]"
      />
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1.5">
          <div className="text-[11px] font-semibold uppercase tracking-[0.22em] text-muted-foreground">
            {t("visitorCta.eyebrow", { year })}
          </div>
          <h2 className="text-lg font-semibold tracking-tight sm:text-xl">
            {t("visitorCta.title", { year })}
          </h2>
          <p className="max-w-xl text-xs text-muted-foreground sm:text-sm">
            {t("visitorCta.description")}
          </p>
        </div>
        <Button asChild className="shrink-0 gap-2 self-start sm:self-center">
          <Link href="/annual">
            <Sparkles className="size-4" aria-hidden="true" />
            <span>{t("visitorCta.cta")}</span>
            <ArrowRight className="size-4" aria-hidden="true" />
          </Link>
        </Button>
      </div>
    </section>
  );
}

export function AnnualSummaryExperience({
  summary,
  isOwner,
  locale,
  appOrigin,
  initialTheme = "newyear",
}: AnnualSummaryExperienceProps) {
  const t = useTranslations("annual");
  const { push } = useRouter();
  const [state, dispatch] = useReducer(
    experienceReducer,
    initialExperienceState,
  );

  const baseKey = `${summary.user.id}:${summary.year}:${summary.generatedAt}`;
  const activeSummary =
    state.refreshed && state.refreshed.baseKey === baseKey
      ? state.refreshed.data
      : summary;
  const theme = state.selectedTheme ?? initialTheme;

  const selectableYears = useMemo(() => {
    const yearSet = new Set<number>([
      activeSummary.year,
      ...activeSummary.availableYears,
    ]);
    return Array.from(yearSet).sort((left, right) => right - left);
  }, [activeSummary.availableYears, activeSummary.year]);

  const handleYearChange = useCallback(
    (nextYearValue: string) => {
      const nextYear = Number.parseInt(nextYearValue, 10);
      if (!Number.isFinite(nextYear) || nextYear === activeSummary.year) {
        return;
      }

      const targetPath = isOwner
        ? `/annual/${nextYear}`
        : `/u/${encodeURIComponent(activeSummary.user.username)}/annual/${nextYear}`;
      push(targetPath);
    },
    [activeSummary.user.username, activeSummary.year, isOwner, push],
  );

  const handleRegenerate = useCallback(async () => {
    if (!isOwner || state.isRegenerating) {
      return;
    }

    dispatch({ type: "startRegenerate" });
    try {
      const response = await fetch(`/api/annual/${activeSummary.year}`, {
        cache: "no-store",
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const nextData = (await response.json()) as AnnualSummaryData;
      dispatch({
        type: "finishRegenerateSuccess",
        baseKey,
        data: nextData,
      });
      toast.success(t("header.regeneratedToast"));
    } catch {
      dispatch({ type: "finishRegenerateError" });
      toast.error(t("header.regenerateError"));
    }
  }, [activeSummary.year, baseKey, isOwner, state.isRegenerating, t]);

  const tabs: Array<{
    id: AnnualViewMode;
    label: string;
    icon: typeof Play;
  }> = [
    { id: "story", label: t("header.tabs.story"), icon: Play },
    { id: "cards", label: t("header.tabs.cards"), icon: LayoutGrid },
    { id: "share", label: t("header.tabs.share"), icon: Share2 },
  ];

  return (
    <div
      data-slot="annual-summary-experience"
      className="mx-auto w-full max-w-6xl space-y-6 font-mono"
    >
      <header className="space-y-4 border border-border/70 bg-card p-4 sm:p-6">
        <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.22em] text-muted-foreground">
                <Sparkles className="size-3.5" aria-hidden="true" />
                {t("header.eyebrow", { year: activeSummary.year })}
              </span>
              <Badge variant="outline" className="text-[11px]">
                {activeSummary.isYearInProgress
                  ? t("header.yearInProgress", {
                      elapsed: activeSummary.elapsedDays,
                      total: activeSummary.totalDaysInYear,
                    })
                  : t("header.fullYear", { year: activeSummary.year })}
              </Badge>
            </div>

            <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
              {isOwner
                ? t("header.ownerTitle", { year: activeSummary.year })
                : t("header.visitorTitle", {
                    username: activeSummary.user.username,
                    year: activeSummary.year,
                  })}
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5">
              <span className="sr-only">{t("header.yearLabel")}</span>
              <Select
                value={String(activeSummary.year)}
                onValueChange={handleYearChange}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={t("header.selectYear")}
                  className="min-w-[96px]"
                >
                  <Calendar
                    className="size-3.5 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {selectableYears.map((yearOption) => (
                    <SelectItem
                      key={`year-${yearOption}`}
                      value={String(yearOption)}
                    >
                      {yearOption}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <fieldset
              aria-label={t("header.themeLabel")}
              className="flex items-center gap-1 border border-border/70 bg-background px-1.5 py-1"
            >
              {ANNUAL_THEME_LIST.map((themeItem) => {
                const selected = themeItem.id === theme;
                return (
                  <button
                    key={themeItem.id}
                    type="button"
                    aria-label={t(`themes.${themeItem.id}`)}
                    aria-pressed={selected}
                    title={t(`themes.${themeItem.id}`)}
                    onClick={() =>
                      dispatch({ type: "setTheme", theme: themeItem.id })
                    }
                    className={cn(
                      "size-4 border transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      selected
                        ? "scale-110 border-foreground ring-1 ring-foreground"
                        : "border-border/70 opacity-75 hover:opacity-100",
                    )}
                    style={{ background: themeItem.swatchGradient }}
                  />
                );
              })}
            </fieldset>

            {isOwner ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={state.isRegenerating}
                onClick={handleRegenerate}
                className="gap-1.5"
              >
                <RefreshCw
                  className={cn(
                    "size-3.5",
                    state.isRegenerating && "animate-spin",
                  )}
                  aria-hidden="true"
                />
                <span>
                  {state.isRegenerating
                    ? t("header.regenerating")
                    : t("header.regenerate")}
                </span>
              </Button>
            ) : (
              <Button asChild variant="outline" size="sm" className="gap-1.5">
                <Link
                  href={`/u/${encodeURIComponent(activeSummary.user.username)}`}
                >
                  <span>{t("header.viewProfile")}</span>
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                </Link>
              </Button>
            )}
          </div>
        </div>

        {activeSummary.hasData ? (
          <div
            role="tablist"
            aria-label={t("header.eyebrow", { year: activeSummary.year })}
            className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-3"
          >
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const selected = state.viewMode === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() =>
                    dispatch({ type: "setViewMode", viewMode: tab.id })
                  }
                  className={cn(
                    "inline-flex items-center gap-2 border px-3 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected
                      ? "border-foreground bg-foreground text-background"
                      : "border-border/70 bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5" aria-hidden="true" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        ) : null}
      </header>

      {!activeSummary.hasData ? (
        <AnnualEmptyState
          summary={activeSummary}
          isOwner={isOwner}
          selectableYears={selectableYears}
          onSelectYear={handleYearChange}
        />
      ) : state.viewMode === "story" ? (
        <AnnualStoryDeck
          key={`deck-${activeSummary.year}-${state.replayKey}`}
          summary={activeSummary}
          theme={theme}
          locale={locale}
          onThemeChange={(nextTheme) =>
            dispatch({ type: "setTheme", theme: nextTheme })
          }
          onViewAllCards={() =>
            dispatch({ type: "setViewMode", viewMode: "cards" })
          }
          onOpenShareStudio={() =>
            dispatch({ type: "setViewMode", viewMode: "share" })
          }
        />
      ) : state.viewMode === "cards" ? (
        <AnnualBentoGrid
          summary={activeSummary}
          theme={theme}
          locale={locale}
          onOpenShareStudio={() =>
            dispatch({ type: "setViewMode", viewMode: "share" })
          }
        />
      ) : (
        <AnnualShareStudio
          summary={activeSummary}
          isOwner={isOwner}
          theme={theme}
          onThemeChange={(nextTheme) =>
            dispatch({ type: "setTheme", theme: nextTheme })
          }
          locale={locale}
          appOrigin={appOrigin}
        />
      )}

      {!isOwner ? <AnnualVisitorCta year={activeSummary.year} /> : null}
    </div>
  );
}
