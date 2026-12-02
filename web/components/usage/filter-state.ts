import { formatDateInput } from "@/lib/usage/format";
import { getUsageSourceLabel } from "@/lib/usage/sources";
import type {
  DashboardPreset,
  UsageFilterKey,
  UsageFilterOptions,
  UsageFilters,
} from "@/lib/usage/types";
import { toCustomRangeInputValue } from "./custom-range";

export type ActiveFilterChip = {
  key: UsageFilterKey;
  label: string;
  value: string;
  outOfRange?: boolean;
};

export type FilterDimensionOption = {
  value: string;
  label: string;
  outOfRange?: boolean;
};

export type FilterMeta = {
  icon: "key" | "device" | "tool" | "model" | "project";
  shortLabel: string;
};

export const FILTER_ORDER: readonly UsageFilterKey[] = [
  "model",
  "projectKey",
  "source",
  "deviceId",
  "apiKeyId",
];

export function getFilterMeta(key: UsageFilterKey): FilterMeta {
  switch (key) {
    case "apiKeyId":
      return { icon: "key", shortLabel: "Keys" };
    case "deviceId":
      return { icon: "device", shortLabel: "Devices" };
    case "source":
      return { icon: "tool", shortLabel: "Tools" };
    case "model":
      return { icon: "model", shortLabel: "Models" };
    case "projectKey":
      return { icon: "project", shortLabel: "Projects" };
    default:
      return { icon: "project", shortLabel: "Filters" };
  }
}

function getBaseOptionsForKey(
  key: UsageFilterKey,
  options: UsageFilterOptions,
): Array<{ value: string; label: string }> {
  switch (key) {
    case "apiKeyId":
      return options.apiKeys.map((option) => ({
        value: option.id,
        label: option.name,
      }));
    case "deviceId":
      return options.devices;
    case "source":
      return options.sources;
    case "model":
      return options.models;
    case "projectKey":
      return options.projects;
  }
}

function getFallbackLabel(key: UsageFilterKey, value: string): string {
  if (key === "source") {
    return getUsageSourceLabel(value);
  }
  return value;
}

export function getFilterDimensionOptions(
  key: UsageFilterKey,
  options: UsageFilterOptions,
  selectedValues?: readonly string[],
): FilterDimensionOption[] {
  const baseOptions = getBaseOptionsForKey(key, options);
  const byValue = new Map(baseOptions.map((item) => [item.value, item.label]));

  const missingSelected: FilterDimensionOption[] = [];
  for (const value of selectedValues ?? []) {
    if (!byValue.has(value)) {
      missingSelected.push({
        value,
        label: getFallbackLabel(key, value),
        outOfRange: true,
      });
    }
  }

  return [
    ...missingSelected,
    ...baseOptions.map((item) => ({
      value: item.value,
      label: item.label,
    })),
  ];
}

export function hasActiveFilters(filters: UsageFilters): boolean {
  return FILTER_ORDER.some((key) => (filters[key]?.length ?? 0) > 0);
}

export function hasActiveDashboardState(
  preset: DashboardPreset,
  filters: UsageFilters,
) {
  return preset !== "7d" || hasActiveFilters(filters);
}

export function getActiveFilterChips(
  filters: UsageFilters,
  options: UsageFilterOptions,
  maxVisible = Number.POSITIVE_INFINITY,
) {
  const active = FILTER_ORDER.flatMap((key) => {
    const values = filters[key];
    if (!values || values.length === 0) {
      return [];
    }

    const baseMap = new Map(
      getBaseOptionsForKey(key, options).map((option) => [
        option.value,
        option.label,
      ]),
    );

    return values.map((value) => {
      const resolved = baseMap.get(value);
      return {
        key,
        label: resolved ?? getFallbackLabel(key, value),
        value,
        ...(resolved === undefined ? { outOfRange: true } : {}),
      } satisfies ActiveFilterChip;
    });
  });

  const visible = Number.isFinite(maxVisible)
    ? active.slice(0, maxVisible)
    : active;

  return {
    visible,
    hiddenCount: Math.max(0, active.length - visible.length),
    totalCount: active.length,
  };
}

function formatMonthDay(dateKey: string, includeYear: boolean): string {
  const shortYear = dateKey.slice(2, 4);
  const monthDay = `${dateKey.slice(5, 7)}/${dateKey.slice(8, 10)}`;
  return includeYear ? `${shortYear}/${monthDay}` : monthDay;
}

export function formatCustomRangeButtonLabel(
  fromIso: string,
  toIso: string,
  timezone: string,
): string {
  const start = toCustomRangeInputValue(fromIso, timezone, "start");
  const end = toCustomRangeInputValue(toIso, timezone, "end");
  const startDate = start.slice(0, 10);
  const startTime = start.slice(11, 16);
  const endDate = end.slice(0, 10);
  const endTime = end.slice(11, 16);
  const rawEndDate = formatDateInput(toIso, timezone);

  if (startTime === "00:00" && endTime === "00:00") {
    const inclusiveEndDate = rawEndDate >= startDate ? rawEndDate : endDate;
    const includeYear = startDate.slice(0, 4) !== inclusiveEndDate.slice(0, 4);

    if (startDate === inclusiveEndDate) {
      return formatMonthDay(startDate, false);
    }

    return `${formatMonthDay(startDate, includeYear)} – ${formatMonthDay(inclusiveEndDate, includeYear)}`;
  }

  const includeYear = startDate.slice(0, 4) !== endDate.slice(0, 4);

  if (startDate === endDate) {
    return `${formatMonthDay(startDate, false)} ${startTime}–${endTime}`;
  }

  return `${formatMonthDay(startDate, includeYear)} ${startTime} – ${formatMonthDay(endDate, includeYear)} ${endTime}`;
}
