import {
  formatDuration,
  formatTokenCount,
  formatUsdAmount,
} from "@/lib/usage/format";

export type KpiMetricKind = "tokens" | "duration" | "count" | "currency";

function roundHalfAwayFromZero(value: number): number {
  const magnitude = Math.round(Math.abs(value));
  return value < 0 ? -magnitude : magnitude;
}

function normalizeKpiDisplayValue(value: number, kind: KpiMetricKind): number {
  const rounded =
    kind === "currency"
      ? roundHalfAwayFromZero(value * 100) / 100
      : roundHalfAwayFromZero(value);
  return Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
}

export function formatKpiMetricValue(
  value: number,
  kind: KpiMetricKind,
  options?: { compact?: boolean },
) {
  const v = normalizeKpiDisplayValue(value, kind);

  if (kind === "currency") {
    return formatUsdAmount(v, "en", options);
  }

  if (kind === "duration") {
    return v < 0
      ? `-${formatDuration(Math.abs(v), options)}`
      : formatDuration(v, options);
  }

  return formatTokenCount(v);
}

export function formatKpiDelta(value: number, kind: KpiMetricKind) {
  const v = normalizeKpiDisplayValue(value, kind);
  const prefix = v > 0 ? "+" : "";
  return `${prefix}${formatKpiMetricValue(v, kind, { compact: true })}`;
}
