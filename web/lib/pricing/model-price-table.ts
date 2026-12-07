import { prisma } from "@/lib/prisma";
import type {
  PricingCatalog,
  PricingCatalogModel,
  PricingCost,
} from "./catalog";
import {
  LOCAL_PRICE_TABLE_PROVIDER_ID,
  MANUAL_PRICE_TABLE_PROVIDER_ID,
} from "./providers";

export type LocalPriceTableStatus = "matched" | "unmatched";
export type LocalPriceTableSource = "catalog" | "jev" | "manual";

export type LocalPriceTableEntry = {
  rawModel: string;
  status: LocalPriceTableStatus;
  source: LocalPriceTableSource;
  providerId: string | null;
  providerName: string | null;
  matchedModelId: string | null;
  matchedModelName: string | null;
  cost: PricingCost | null;
  confidence: number | null;
  resolvedAt: Date;
  expiresAt: Date | null;
  updatedAt: Date;
};

export type UpsertLocalPriceTableInput = {
  rawModel: string;
  status: LocalPriceTableStatus;
  source: LocalPriceTableSource;
  providerId?: string | null;
  providerName?: string | null;
  matchedModelId?: string | null;
  matchedModelName?: string | null;
  cost?: PricingCost | null;
  confidence?: number | null;
  expiresAt?: Date | null;
};

export const MATCHED_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const UNMATCHED_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LOCAL_PRICE_TABLE_MEMORY_TTL_MS = 60_000;

let cachedEntries: {
  entries: LocalPriceTableEntry[];
  expiresAt: number;
} | null = null;

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

function buildPricingCostFromColumns(row: {
  inputCost: number | null;
  outputCost: number | null;
  reasoningCost: number | null;
  cacheReadCost: number | null;
  cacheWriteCost: number | null;
}): PricingCost | null {
  const cost: PricingCost = {};
  let hasAny = false;

  if (
    typeof row.inputCost === "number" &&
    Number.isFinite(row.inputCost) &&
    row.inputCost >= 0
  ) {
    cost.input = row.inputCost;
    hasAny = true;
  }
  if (
    typeof row.outputCost === "number" &&
    Number.isFinite(row.outputCost) &&
    row.outputCost >= 0
  ) {
    cost.output = row.outputCost;
    hasAny = true;
  }
  if (
    typeof row.reasoningCost === "number" &&
    Number.isFinite(row.reasoningCost) &&
    row.reasoningCost >= 0
  ) {
    cost.reasoning = row.reasoningCost;
    hasAny = true;
  }
  if (
    typeof row.cacheReadCost === "number" &&
    Number.isFinite(row.cacheReadCost) &&
    row.cacheReadCost >= 0
  ) {
    cost.cache_read = row.cacheReadCost;
    hasAny = true;
  }
  if (
    typeof row.cacheWriteCost === "number" &&
    Number.isFinite(row.cacheWriteCost) &&
    row.cacheWriteCost >= 0
  ) {
    cost.cache_write = row.cacheWriteCost;
    hasAny = true;
  }

  return hasAny ? cost : null;
}

function mapRowToEntry(row: {
  rawModel: string;
  status: LocalPriceTableStatus;
  source: LocalPriceTableSource;
  providerId: string | null;
  providerName: string | null;
  matchedModelId: string | null;
  matchedModelName: string | null;
  inputCost: number | null;
  outputCost: number | null;
  reasoningCost: number | null;
  cacheReadCost: number | null;
  cacheWriteCost: number | null;
  confidence: number | null;
  resolvedAt: Date;
  expiresAt: Date | null;
  updatedAt: Date;
}): LocalPriceTableEntry {
  return {
    rawModel: row.rawModel,
    status: row.status,
    source: row.source,
    providerId: row.providerId,
    providerName: row.providerName,
    matchedModelId: row.matchedModelId,
    matchedModelName: row.matchedModelName,
    cost: buildPricingCostFromColumns(row),
    confidence: row.confidence,
    resolvedAt: row.resolvedAt,
    expiresAt: row.expiresAt,
    updatedAt: row.updatedAt,
  };
}

export function invalidateModelPriceTableCache() {
  cachedEntries = null;
}

export async function loadActiveLocalPriceTableEntries(): Promise<
  LocalPriceTableEntry[]
> {
  const nowMs = Date.now();
  if (cachedEntries && cachedEntries.expiresAt > nowMs) {
    return cachedEntries.entries;
  }

  try {
    if (!prisma?.modelPricingCache?.findMany) {
      return [];
    }

    const now = new Date(nowMs);
    const rows = await prisma.modelPricingCache.findMany({
      where: {
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
    });
    const entries = rows.map(mapRowToEntry);
    cachedEntries = {
      entries,
      expiresAt: nowMs + LOCAL_PRICE_TABLE_MEMORY_TTL_MS,
    };
    return entries;
  } catch {
    return [];
  }
}

export function attachLocalPriceTableToCatalog(
  baseCatalog: PricingCatalog | null,
  entries: readonly LocalPriceTableEntry[],
): PricingCatalog | null {
  const matchedEntries = entries.filter(
    (entry) => entry.status === "matched" && entry.rawModel,
  );

  if (matchedEntries.length === 0) {
    return baseCatalog;
  }

  const manualModels = new Map<string, PricingCatalogModel>();
  const localModels = new Map<string, PricingCatalogModel>();

  for (const entry of matchedEntries) {
    const key = normalizeKey(entry.rawModel);
    if (!key) continue;

    // For non-manual entries that point to an upstream catalog model, prefer
    // the live upstream cost when present so price updates flow through
    // automatically, while retaining the persisted snapshot as a fallback.
    let liveCost: PricingCost | null = null;
    let liveProviderName: string | null = null;
    let liveModelId: string | null = null;
    let liveModelName: string | null = null;

    if (
      entry.source !== "manual" &&
      baseCatalog &&
      entry.providerId &&
      entry.matchedModelId
    ) {
      const upstreamProvider = baseCatalog.get(entry.providerId);
      const upstreamModel = upstreamProvider?.modelsByLower.get(
        normalizeKey(entry.matchedModelId),
      );
      if (upstreamModel?.cost != null) {
        liveCost = upstreamModel.cost;
        liveProviderName = upstreamProvider?.name ?? null;
        liveModelId = upstreamModel.id;
        liveModelName = upstreamModel.name;
      }
    }

    const resolvedCost = liveCost ?? entry.cost;
    if (!resolvedCost) {
      continue;
    }

    const modelId = liveModelId ?? entry.matchedModelId ?? entry.rawModel;
    const modelName = liveModelName ?? entry.matchedModelName ?? modelId;
    const resolvedProviderId =
      entry.providerId ??
      (entry.source === "manual"
        ? MANUAL_PRICE_TABLE_PROVIDER_ID
        : LOCAL_PRICE_TABLE_PROVIDER_ID);
    const resolvedProviderName =
      liveProviderName ??
      entry.providerName ??
      (entry.source === "manual" ? "Manual Override" : "Cached Price Table");

    const catalogModel: PricingCatalogModel = {
      id: modelId,
      name: modelName,
      cost: resolvedCost,
      resolvedProviderId,
      resolvedProviderName,
    };

    if (entry.source === "manual") {
      manualModels.set(key, catalogModel);
    } else {
      localModels.set(key, catalogModel);
    }
  }

  if (manualModels.size === 0 && localModels.size === 0) {
    return baseCatalog;
  }

  const augmented: PricingCatalog = baseCatalog
    ? new Map(baseCatalog)
    : new Map();

  if (manualModels.size > 0) {
    augmented.set(MANUAL_PRICE_TABLE_PROVIDER_ID, {
      id: MANUAL_PRICE_TABLE_PROVIDER_ID,
      name: "Manual Override",
      modelsByLower: manualModels,
    });
  }

  if (localModels.size > 0) {
    augmented.set(LOCAL_PRICE_TABLE_PROVIDER_ID, {
      id: LOCAL_PRICE_TABLE_PROVIDER_ID,
      name: "Cached Price Table",
      modelsByLower: localModels,
    });
  }

  return augmented;
}

export async function getLocalPriceTableEntry(
  rawModel: string,
): Promise<LocalPriceTableEntry | null> {
  const key = normalizeKey(rawModel);
  if (!key || !prisma?.modelPricingCache?.findUnique) {
    return null;
  }

  const row = await prisma.modelPricingCache.findUnique({
    where: { rawModel: key },
  });
  if (!row) {
    return null;
  }

  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
    return null;
  }

  return mapRowToEntry(row);
}

export async function upsertModelPricingCacheEntry(
  input: UpsertLocalPriceTableInput,
): Promise<LocalPriceTableEntry> {
  const key = normalizeKey(input.rawModel);
  if (!key) {
    throw new Error("rawModel must be non-empty");
  }

  const now = new Date();
  const data = {
    status: input.status,
    source: input.source,
    providerId: input.providerId ?? null,
    providerName: input.providerName ?? null,
    matchedModelId: input.matchedModelId ?? null,
    matchedModelName: input.matchedModelName ?? null,
    inputCost: input.cost?.input ?? null,
    outputCost: input.cost?.output ?? null,
    reasoningCost: input.cost?.reasoning ?? null,
    cacheReadCost: input.cost?.cache_read ?? null,
    cacheWriteCost: input.cost?.cache_write ?? null,
    confidence: input.confidence ?? null,
    resolvedAt: now,
    expiresAt: input.expiresAt ?? null,
  };

  const row = await prisma.modelPricingCache.upsert({
    where: { rawModel: key },
    create: {
      rawModel: key,
      ...data,
    },
    update: data,
  });

  invalidateModelPriceTableCache();
  return mapRowToEntry(row);
}

export async function deleteModelPricingCacheEntry(
  rawModel: string,
): Promise<boolean> {
  const key = normalizeKey(rawModel);
  if (!key) {
    return false;
  }

  const result = await prisma.modelPricingCache.deleteMany({
    where: { rawModel: key },
  });
  invalidateModelPriceTableCache();
  return result.count > 0;
}

export async function listModelPricingCacheEntries(options?: {
  status?: LocalPriceTableStatus;
  query?: string;
  limit?: number;
}): Promise<{
  entries: LocalPriceTableEntry[];
  summary: {
    total: number;
    matched: number;
    unmatched: number;
    manual: number;
    jev: number;
    catalog: number;
  };
}> {
  const trimmedQuery = options?.query?.trim().toLowerCase() ?? "";
  const limit = Math.min(Math.max(1, options?.limit ?? 200), 500);

  const where = {
    ...(options?.status ? { status: options.status } : {}),
    ...(trimmedQuery
      ? {
          OR: [
            {
              rawModel: {
                contains: trimmedQuery,
                mode: "insensitive" as const,
              },
            },
            {
              matchedModelId: {
                contains: trimmedQuery,
                mode: "insensitive" as const,
              },
            },
            {
              providerId: {
                contains: trimmedQuery,
                mode: "insensitive" as const,
              },
            },
          ],
        }
      : {}),
  };

  const [rows, allMeta] = await Promise.all([
    prisma.modelPricingCache.findMany({
      where,
      orderBy: [{ updatedAt: "desc" }],
      take: limit,
    }),
    prisma.modelPricingCache.findMany({
      select: { status: true, source: true },
    }),
  ]);

  let matched = 0;
  let unmatched = 0;
  let manual = 0;
  let jev = 0;
  let catalog = 0;

  for (const item of allMeta) {
    if (item.status === "matched") matched += 1;
    else unmatched += 1;
    if (item.source === "manual") manual += 1;
    else if (item.source === "jev") jev += 1;
    else catalog += 1;
  }

  return {
    entries: rows.map(mapRowToEntry),
    summary: {
      total: allMeta.length,
      matched,
      unmatched,
      manual,
      jev,
      catalog,
    },
  };
}
