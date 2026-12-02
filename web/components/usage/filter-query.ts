export type UsageHrefUpdates = Record<
  string,
  string | readonly string[] | null
>;

export function buildUsageHref(
  currentSearch: string,
  updates: UsageHrefUpdates,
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

  return query ? `/usage?${query}` : "/usage";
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
