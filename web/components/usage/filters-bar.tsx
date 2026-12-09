"use client";

import {
  Brain,
  CalendarDays,
  Check,
  Folder,
  KeyRound,
  Monitor,
  Search,
  SlidersHorizontal,
  Wrench,
  X,
} from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { type ReactNode, Suspense, useMemo, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useRouter } from "@/i18n/navigation";
import type {
  DashboardPreset,
  UsageFilterKey,
  UsageFilterOptions,
  UsageFilters,
} from "@/lib/usage/types";
import { cn } from "@/lib/utils";
import { isCustomRangeValid, toCustomRangeInputValue } from "./custom-range";
import {
  buildUsageHref,
  toggleFilterValue,
  type UsageHrefUpdates,
} from "./filter-query";
import {
  FILTER_ORDER,
  formatCustomRangeButtonLabel,
  getActiveFilterChips,
  getFilterDimensionOptions,
  getFilterMeta,
  hasActiveFilters,
} from "./filter-state";
import { RefreshControls } from "./refresh-controls";

type FiltersBarProps = {
  preset: DashboardPreset;
  range: {
    from: string;
    to: string;
    timezone: string;
  };
  filters: UsageFilters;
  options: UsageFilterOptions;
  basePath?: string;
  lastSyncedAt?: string | null;
  lastSyncedText?: string;
  cliSetupSlot?: ReactNode;
  shareSlot?: ReactNode;
  adminSlot?: ReactNode;
  /** Legacy alias kept for compatibility. */
  badgesSlot?: ReactNode;
};

const PRESETS: DashboardPreset[] = ["1d", "7d", "30d", "custom"];

const iconMap = {
  key: KeyRound,
  device: Monitor,
  tool: Wrench,
  model: Brain,
  project: Folder,
} as const;

const DIMENSION_LABEL_KEYS: Record<
  UsageFilterKey,
  "keys" | "devices" | "tools" | "models" | "projects"
> = {
  apiKeyId: "keys",
  deviceId: "devices",
  source: "tools",
  model: "models",
  projectKey: "projects",
};

function FilterIcon({
  type,
  className = "size-3.5",
}: {
  type: keyof typeof iconMap;
  className?: string;
}) {
  const Icon = iconMap[type] ?? SlidersHorizontal;
  return <Icon className={className} />;
}

function getPresetLabel(
  value: DashboardPreset,
  range: FiltersBarProps["range"],
  t: ReturnType<typeof useTranslations<"usage.filters">>,
) {
  if (value === "custom") {
    return formatCustomRangeButtonLabel(range.from, range.to, range.timezone);
  }
  if (value === "1d") return t("today");
  if (value === "7d") return t("preset7d");
  return t("preset30d");
}

function cloneFilters(filters: UsageFilters): UsageFilters {
  return {
    ...(filters.model?.length ? { model: [...filters.model] } : {}),
    ...(filters.projectKey?.length
      ? { projectKey: [...filters.projectKey] }
      : {}),
    ...(filters.source?.length ? { source: [...filters.source] } : {}),
    ...(filters.deviceId?.length ? { deviceId: [...filters.deviceId] } : {}),
    ...(filters.apiKeyId?.length ? { apiKeyId: [...filters.apiKeyId] } : {}),
  };
}

function FiltersBarInner({
  preset,
  range,
  filters,
  options,
  basePath = "/usage",
  lastSyncedAt,
  lastSyncedText,
  cliSetupSlot,
  shareSlot,
  adminSlot,
  badgesSlot,
}: FiltersBarProps) {
  const t = useTranslations("usage.filters");
  const { replace } = useRouter();
  const searchParams = useSearchParams();
  const [isCustomOpen, setIsCustomOpen] = useState(false);
  const [isFiltersOpen, setIsFiltersOpen] = useState(false);
  const [customFrom, setCustomFrom] = useState(() =>
    toCustomRangeInputValue(range.from, range.timezone, "start"),
  );
  const [customTo, setCustomTo] = useState(() =>
    toCustomRangeInputValue(range.to, range.timezone, "end"),
  );
  const [draftFilters, setDraftFilters] = useState<UsageFilters>(() =>
    cloneFilters(filters),
  );
  const [activeDimension, setActiveDimension] =
    useState<UsageFilterKey>("model");
  const [searchQuery, setSearchQuery] = useState("");

  const activeChips = useMemo(
    () => getActiveFilterChips(filters, options),
    [filters, options],
  );

  const updateParams = (updates: UsageHrefUpdates) => {
    replace(buildUsageHref(searchParams.toString(), updates, basePath));
  };

  const setPreset = (nextPreset: DashboardPreset) => {
    if (nextPreset === "custom") {
      setIsCustomOpen(true);
      return;
    }

    updateParams({
      preset: nextPreset === "7d" ? null : nextPreset,
      from: null,
      to: null,
    });
  };

  const applyCustomRange = () => {
    if (!isCustomRangeValid(customFrom, customTo)) {
      return;
    }

    updateParams({
      preset: "custom",
      from: customFrom,
      to: customTo,
    });
    setIsCustomOpen(false);
  };

  const visibleDimensions = useMemo(
    () =>
      FILTER_ORDER.map((key) => ({
        key,
        meta: getFilterMeta(key),
        label: t(DIMENSION_LABEL_KEYS[key]),
        options: getFilterDimensionOptions(key, options, draftFilters[key]),
      })).filter((dim) => dim.options.length > 0),
    [draftFilters, options, t],
  );

  const currentDimension =
    visibleDimensions.find((dim) => dim.key === activeDimension) ??
    visibleDimensions[0] ??
    null;

  const filteredDimensionOptions = useMemo(() => {
    if (!currentDimension) {
      return [];
    }

    const query = searchQuery.trim().toLowerCase();
    if (!query) {
      return currentDimension.options;
    }

    return currentDimension.options.filter(
      (option) =>
        option.label.toLowerCase().includes(query) ||
        option.value.toLowerCase().includes(query),
    );
  }, [currentDimension, searchQuery]);

  const handleFiltersOpenChange = (open: boolean) => {
    setIsFiltersOpen(open);
    if (open) {
      const nextDraft = cloneFilters(filters);
      setDraftFilters(nextDraft);
      setSearchQuery("");
      const preferred =
        FILTER_ORDER.find(
          (key) =>
            (nextDraft[key]?.length ?? 0) > 0 &&
            getFilterDimensionOptions(key, options, nextDraft[key]).length > 0,
        ) ??
        FILTER_ORDER.find(
          (key) =>
            getFilterDimensionOptions(key, options, nextDraft[key]).length > 0,
        ) ??
        "model";
      setActiveDimension(preferred);
    }
  };

  const toggleDraftValue = (key: UsageFilterKey, value: string) => {
    setDraftFilters((current) => {
      const nextValues = toggleFilterValue(current[key], value);
      return {
        ...current,
        [key]: nextValues ?? undefined,
      };
    });
  };

  const clearDraftFilters = () => {
    setDraftFilters({});
  };

  const applyDraftFilters = () => {
    const updates: UsageHrefUpdates = {};
    for (const key of FILTER_ORDER) {
      const values = draftFilters[key];
      updates[key] = values && values.length > 0 ? values : null;
    }
    updateParams(updates);
    setIsFiltersOpen(false);
  };

  const removeSingleFilter = (key: UsageFilterKey, value: string) => {
    updateParams({
      [key]: toggleFilterValue(filters[key], value),
    });
  };

  const clearAllCommittedFilters = () => {
    updateParams({
      apiKeyId: null,
      deviceId: null,
      source: null,
      model: null,
      projectKey: null,
    });
  };

  const rightShareSlot = shareSlot ?? badgesSlot;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <fieldset
            aria-label={t("timeRangeLabel")}
            className="inline-flex min-w-0 flex-wrap items-center gap-0.5 rounded-lg border border-border/70 bg-muted/40 p-0.5"
          >
            {PRESETS.map((item) =>
              item === "custom" ? (
                <Popover
                  key={item}
                  open={isCustomOpen}
                  onOpenChange={(open) => {
                    setIsCustomOpen(open);
                    if (open) {
                      setCustomFrom(
                        toCustomRangeInputValue(
                          range.from,
                          range.timezone,
                          "start",
                        ),
                      );
                      setCustomTo(
                        toCustomRangeInputValue(
                          range.to,
                          range.timezone,
                          "end",
                        ),
                      );
                    }
                  }}
                >
                  <PopoverTrigger asChild>
                    <Button
                      type="button"
                      variant={preset === item ? "secondary" : "ghost"}
                      size="sm"
                      aria-pressed={preset === item}
                      className={cn(
                        "h-7 gap-1.5 rounded-md px-2.5 text-xs font-medium",
                        preset === item
                          ? "bg-background text-foreground shadow-xs hover:bg-background"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <CalendarDays className="size-3.5" />
                      <span>
                        {preset === "custom"
                          ? getPresetLabel(item, range, t)
                          : t("custom")}
                      </span>
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-80 p-4">
                    <div className="space-y-4">
                      <div className="space-y-1">
                        <div className="font-medium">
                          {t("customRangeTitle")}
                        </div>
                        <p className="text-sm text-muted-foreground">
                          {t("customRangeDescription", {
                            timezone: range.timezone,
                          })}
                        </p>
                      </div>
                      <div className="grid gap-3">
                        <div className="space-y-2">
                          <Label htmlFor="custom-from">{t("from")}</Label>
                          <Input
                            id="custom-from"
                            type="datetime-local"
                            value={customFrom}
                            onChange={(event) =>
                              setCustomFrom(event.target.value)
                            }
                          />
                        </div>
                        <div className="space-y-2">
                          <Label htmlFor="custom-to">{t("to")}</Label>
                          <Input
                            id="custom-to"
                            type="datetime-local"
                            value={customTo}
                            onChange={(event) =>
                              setCustomTo(event.target.value)
                            }
                          />
                        </div>
                        <Button
                          type="button"
                          disabled={!isCustomRangeValid(customFrom, customTo)}
                          onClick={applyCustomRange}
                        >
                          {t("apply")}
                        </Button>
                      </div>
                    </div>
                  </PopoverContent>
                </Popover>
              ) : (
                <Button
                  key={item}
                  type="button"
                  variant={preset === item ? "secondary" : "ghost"}
                  size="sm"
                  aria-pressed={preset === item}
                  className={cn(
                    "h-7 rounded-md px-2.5 text-xs font-medium",
                    preset === item
                      ? "bg-background text-foreground shadow-xs hover:bg-background"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  onClick={() => setPreset(item)}
                >
                  {getPresetLabel(item, range, t)}
                </Button>
              ),
            )}
          </fieldset>

          <Popover open={isFiltersOpen} onOpenChange={handleFiltersOpenChange}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant={activeChips.totalCount > 0 ? "secondary" : "outline"}
                size="sm"
                className="h-8 gap-1.5"
              >
                <SlidersHorizontal className="size-3.5" />
                <span>{t("filters")}</span>
                {activeChips.totalCount > 0 ? (
                  <Badge
                    variant="outline"
                    className="h-4.5 rounded-full px-1.5 text-[11px] tabular-nums"
                  >
                    {activeChips.totalCount}
                  </Badge>
                ) : null}
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              className="w-[min(94vw,540px)] gap-0 overflow-hidden p-0"
            >
              <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2.5">
                <div className="text-sm font-medium">{t("filters")}</div>
                <span className="text-xs text-muted-foreground">
                  {t("scopedToRange")}
                </span>
              </div>

              {visibleDimensions.length === 0 ? (
                <div className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {t("noOptionsInRange")}
                </div>
              ) : (
                <div className="flex flex-col sm:flex-row">
                  <div className="flex shrink-0 flex-row gap-1 overflow-x-auto border-b border-border/60 bg-muted/20 p-2 sm:w-36 sm:flex-col sm:border-r sm:border-b-0">
                    {visibleDimensions.map((dim) => {
                      const selectedCount = draftFilters[dim.key]?.length ?? 0;
                      const isActive = currentDimension?.key === dim.key;

                      return (
                        <button
                          key={dim.key}
                          type="button"
                          className={cn(
                            "flex shrink-0 items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium transition-colors",
                            isActive
                              ? "bg-background text-foreground shadow-xs"
                              : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                          )}
                          onClick={() => {
                            setActiveDimension(dim.key);
                            setSearchQuery("");
                          }}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <FilterIcon
                              type={dim.meta.icon}
                              className="size-3.5 shrink-0"
                            />
                            <span className="truncate">{dim.label}</span>
                          </span>
                          {selectedCount > 0 ? (
                            <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold text-primary-foreground tabular-nums">
                              {selectedCount}
                            </span>
                          ) : (
                            <span className="shrink-0 text-[10px] text-muted-foreground/75 tabular-nums">
                              {dim.options.length}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex min-w-0 flex-1 flex-col gap-2 p-2.5">
                    <div className="relative">
                      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                      <Input
                        value={searchQuery}
                        onChange={(event) => setSearchQuery(event.target.value)}
                        placeholder={t("searchPlaceholder")}
                        aria-label={t("searchPlaceholder")}
                        className="h-8 pl-8 text-xs"
                      />
                    </div>

                    <div
                      role="listbox"
                      aria-multiselectable="true"
                      aria-label={currentDimension?.label}
                      className="max-h-[240px] space-y-0.5 overflow-y-auto pr-1"
                    >
                      {filteredDimensionOptions.length === 0 ? (
                        <div className="py-6 text-center text-xs text-muted-foreground">
                          {t("noMatchingOptions")}
                        </div>
                      ) : (
                        filteredDimensionOptions.map((option) => {
                          const dimKey = currentDimension?.key;
                          const checked = dimKey
                            ? (draftFilters[dimKey]?.includes(option.value) ??
                              false)
                            : false;

                          return (
                            <button
                              key={option.value}
                              type="button"
                              role="option"
                              aria-selected={checked}
                              className={cn(
                                "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                                checked
                                  ? "bg-muted/70 font-medium text-foreground"
                                  : "text-foreground/90 hover:bg-muted/40",
                              )}
                              onClick={() => {
                                if (dimKey) {
                                  toggleDraftValue(dimKey, option.value);
                                }
                              }}
                            >
                              <span
                                aria-hidden="true"
                                className={cn(
                                  "inline-flex size-4 shrink-0 items-center justify-center rounded border transition-colors",
                                  checked
                                    ? "border-primary bg-primary text-primary-foreground"
                                    : "border-border bg-background",
                                )}
                              >
                                {checked ? (
                                  <Check className="size-3" strokeWidth={2.5} />
                                ) : null}
                              </span>
                              <span
                                className="min-w-0 flex-1 truncate"
                                title={option.label}
                              >
                                {option.label}
                              </span>
                              {option.outOfRange ? (
                                <Badge
                                  variant="outline"
                                  className="h-4 shrink-0 px-1 text-[10px] font-normal text-muted-foreground"
                                >
                                  {t("outOfRange")}
                                </Badge>
                              ) : null}
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>
                </div>
              )}

              <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-muted/20 px-3 py-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={!hasActiveFilters(draftFilters)}
                  onClick={clearDraftFilters}
                >
                  {t("clearAll")}
                </Button>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => setIsFiltersOpen(false)}
                  >
                    {t("cancel")}
                  </Button>
                  <Button type="button" size="xs" onClick={applyDraftFilters}>
                    {t("apply")}
                  </Button>
                </div>
              </div>
            </PopoverContent>
          </Popover>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <RefreshControls
            lastSyncedAt={lastSyncedAt}
            lastSyncedText={lastSyncedText}
            cliSetupSlot={cliSetupSlot}
          />
          {rightShareSlot}
          {adminSlot}
        </div>
      </div>

      {activeChips.visible.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {activeChips.visible.map((chip) => {
            const meta = getFilterMeta(chip.key);

            return (
              <Button
                key={`${chip.key}-${chip.value}`}
                type="button"
                variant="outline"
                size="xs"
                title={chip.label}
                className={cn(
                  "max-w-[220px] gap-1.5 bg-background/80",
                  chip.outOfRange && "border-dashed text-muted-foreground",
                )}
                onClick={() => removeSingleFilter(chip.key, chip.value)}
              >
                <FilterIcon type={meta.icon} className="size-3" />
                <span className="truncate">{chip.label}</span>
                <X className="size-3 shrink-0 opacity-70" />
              </Button>
            );
          })}

          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-muted-foreground hover:text-foreground"
            onClick={clearAllCommittedFilters}
          >
            {t("clearAll")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function FiltersBar(props: FiltersBarProps) {
  return (
    <Suspense fallback={null}>
      <FiltersBarInner {...props} />
    </Suspense>
  );
}
