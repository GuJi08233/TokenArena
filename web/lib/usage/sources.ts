import { SUPPORTED_TOOLS } from "@/lib/landing/supported-tools";

/**
 * Single source of truth for official CLI tool identifiers.
 *
 * Non-official / custom `source` strings are still accepted on ingest and
 * shown in the user's personal `/usage` dashboard, but are excluded from all
 * leaderboards, public rankings, landing stats, achievements, and public
 * profile / badge aggregates.
 */
export const OFFICIAL_TOOL_SOURCES: readonly string[] = SUPPORTED_TOOLS.map(
  (tool) => tool.id,
);

const officialToolSourceSet = new Set<string>(OFFICIAL_TOOL_SOURCES);

export function isOfficialToolSource(source: string): boolean {
  return officialToolSourceSet.has(source);
}

/** Prisma `where.source` filter matching only official tool sources. */
export function getOfficialToolSourceFilter(): { in: string[] } {
  return { in: [...OFFICIAL_TOOL_SOURCES] };
}

/** Read-side product grouping only. Never normalize persisted upload identities. */
export function normalizeUsageSource(source: string): string {
  return source === "snow-app" ? "snow" : source;
}

/**
 * Sources tracked via token buckets only. Incoming session rows for these
 * sources (for example from an older CLI daemon) are ignored at ingest time.
 */
export function isTokenOnlyUsageSource(source: string): boolean {
  return normalizeUsageSource(source) === "muse";
}

export function getUsageSourceLabel(source: string): string {
  const normalized = normalizeUsageSource(source);
  return normalized === "snow" ? "Snow" : normalized;
}

/** Match both ledgers without rewriting or replaying either snapshot. */
export function getUsageSourceFilter(
  source: string | readonly string[],
): string | { in: string[] } {
  const inputs = typeof source === "string" ? [source] : source;
  const expanded = Array.from(
    new Set(
      inputs.flatMap((value) =>
        normalizeUsageSource(value) === "snow" ? ["snow", "snow-app"] : [value],
      ),
    ),
  );

  return expanded.length === 1 ? expanded[0] : { in: expanded };
}
