export type UsageHrefUpdates = Record<
  string,
  string | readonly string[] | null
>;

const ADMIN_USAGE_DATE_MIN_MS = Date.UTC(2000, 0, 1);
const ADMIN_USAGE_DATE_MAX_MS = Date.UTC(2100, 0, 1);
const ANOMALY_WINDOW_BUCKET_MS = 30 * 60 * 1000;

export function getAdminUserUsageBasePath(userId: string) {
  return `/admin/users/${encodeURIComponent(userId)}/usage`;
}

export function buildUsageHref(
  currentSearch: string,
  updates: UsageHrefUpdates,
  basePath = "/usage",
) {
  const next = new URLSearchParams(currentSearch);

  for (const [key, value] of Object.entries(updates)) {
    next.delete(key);

    if (Array.isArray(value)) {
      const seen = new Set<string>();
      for (const item of value) {
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        next.append(key, trimmed);
      }
    } else if (typeof value === "string" && value.trim().length > 0) {
      next.set(key, value.trim());
    }
  }

  const query = next.toString();

  return query ? `${basePath}?${query}` : basePath;
}

export function buildAdminUserUsageHref(
  userId: string,
  options?: {
    from?: string | null;
    to?: string | null;
    source?: string | null;
    preserveRangeFromSearch?: string | null;
  },
) {
  const basePath = getAdminUserUsageBasePath(userId);
  const params = new URLSearchParams();

  if (options?.preserveRangeFromSearch) {
    const current = new URLSearchParams(options.preserveRangeFromSearch);
    const preset = current.get("preset")?.trim();
    if (preset === "custom") {
      const from = current.get("from")?.trim();
      const to = current.get("to")?.trim();
      if (from && to) {
        params.set("preset", "custom");
        params.set("from", from);
        params.set("to", to);
      }
    } else if (preset && preset !== "7d") {
      params.set("preset", preset);
    }
  } else if (options?.from || options?.to) {
    const startRaw = options.from ?? options.to;
    const endRaw = options.to ?? options.from;
    if (startRaw && endRaw) {
      const startMs = Date.parse(startRaw);
      const endMs = Date.parse(endRaw);
      if (
        Number.isFinite(startMs) &&
        Number.isFinite(endMs) &&
        startMs <= endMs &&
        startMs >= ADMIN_USAGE_DATE_MIN_MS &&
        endMs < ADMIN_USAGE_DATE_MAX_MS
      ) {
        const inclusiveEndMs = Math.min(
          endMs + ANOMALY_WINDOW_BUCKET_MS,
          ADMIN_USAGE_DATE_MAX_MS - 1000,
        );
        params.set("preset", "custom");
        params.set("from", new Date(startMs).toISOString());
        params.set("to", new Date(inclusiveEndMs).toISOString());
      }
    }
  }

  const source = options?.source?.trim();
  if (source) {
    params.set("source", source);
  }

  const query = params.toString();
  return query ? `${basePath}?${query}` : basePath;
}

export function toggleFilterValue(
  current: readonly string[] | undefined,
  value: string,
): string[] | null {
  const existing = current ?? [];
  const next = existing.includes(value)
    ? existing.filter((item) => item !== value)
    : [...existing, value];

  return next.length > 0 ? next : null;
}
