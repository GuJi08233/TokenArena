import { unstable_cache } from "next/cache";
import { cache } from "react";

import { OFFICIAL_PRICING_PROVIDER_IDS } from "./providers";

export const PRIMARY_PRICING_CATALOG_URL =
  "https://basellm.github.io/llm-metadata/api/all.json";
export const PRIMARY_PRICING_MANIFEST_URL =
  "https://basellm.github.io/llm-metadata/api/manifest.json";
export const FALLBACK_PRICING_CATALOG_URL = "https://models.dev/api.json";

const PRICING_CATALOG_REVALIDATE_SECONDS = 60 * 60 * 12;
const PRICING_CATALOG_CACHE_KEY = "pricing-catalog-v2";
const PRICING_CATALOG_FETCH_TIMEOUT_MS = 15_000;
const PRICING_MANIFEST_FETCH_TIMEOUT_MS = 5_000;

const DEFAULT_PRICING_EXCHANGE_RATES: Readonly<Record<string, number>> = {
  CNY: 7.3,
  EUR: 0.92,
};

const TOKEN_COST_KEYS = [
  "input",
  "output",
  "reasoning",
  "cache_read",
  "cache_write",
] as const;

export type PricingCost = {
  input?: number;
  output?: number;
  reasoning?: number;
  cache_read?: number;
  cache_write?: number;
};

type RawPricingCost = PricingCost & {
  currency?: unknown;
  [key: string]: unknown;
};

export type PricingCatalogModel = {
  id: string;
  name: string;
  cost: PricingCost | null;
};

type PricingCatalogProvider = {
  id: string;
  name: string;
  modelsByLower: Map<string, PricingCatalogModel>;
};

export type PricingCatalog = Map<string, PricingCatalogProvider>;

type RawCatalogPayload = Record<
  string,
  {
    id?: string;
    name?: string;
    subscription?: boolean;
    models?: Record<
      string,
      {
        id?: string;
        name?: string;
        cost?: RawPricingCost | null;
      }
    >;
  }
>;

type RawManifestPayload = {
  exchangeRates?: Record<string, unknown>;
  newapi?: {
    exchangeRates?: Record<string, unknown>;
  };
};

type SerializedPricingCatalogModel = readonly [
  lookupKey: string,
  modelId: string,
  modelName: string | null,
  cost: PricingCost | null,
];

type SerializedPricingCatalogProvider = readonly [
  providerId: string,
  providerName: string | null,
  models: SerializedPricingCatalogModel[],
];

export type SerializedPricingCatalog = SerializedPricingCatalogProvider[];

export function normalizeModelLookupKey(value: string) {
  return value.trim().toLowerCase();
}

export function normalizePricingCost(
  rawCost: RawPricingCost | null | undefined,
  exchangeRates: Readonly<
    Record<string, number>
  > = DEFAULT_PRICING_EXCHANGE_RATES,
): PricingCost | null {
  if (!rawCost || typeof rawCost !== "object") {
    return null;
  }

  const rawCurrency =
    typeof rawCost.currency === "string"
      ? rawCost.currency.trim().toUpperCase()
      : "USD";
  let divisor = 1;

  if (rawCurrency && rawCurrency !== "USD") {
    const rate = exchangeRates[rawCurrency];
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
      return null;
    }
    divisor = rate;
  }

  const normalized: PricingCost = {};
  let hasAnyTokenRate = false;

  for (const key of TOKEN_COST_KEYS) {
    const value = rawCost[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      continue;
    }

    normalized[key] =
      divisor === 1
        ? value
        : Math.round((value / divisor) * 1_000_000) / 1_000_000;
    hasAnyTokenRate = true;
  }

  return hasAnyTokenRate ? normalized : null;
}

export function createPricingCatalogSnapshot(
  payload: RawCatalogPayload,
  providerIds?: ReadonlySet<string>,
  exchangeRates: Readonly<
    Record<string, number>
  > = DEFAULT_PRICING_EXCHANGE_RATES,
): SerializedPricingCatalog {
  const snapshot: SerializedPricingCatalog = [];

  for (const [providerKey, providerValue] of Object.entries(payload)) {
    if (
      !providerValue ||
      typeof providerValue !== "object" ||
      providerValue.subscription === true
    ) {
      continue;
    }

    const providerId = providerValue.id ?? providerKey;
    if (!providerId || (providerIds && !providerIds.has(providerId))) {
      continue;
    }

    const providerName = providerValue.name ?? providerId;
    const serializedModels: SerializedPricingCatalogModel[] = [];
    const rawModels = providerValue.models;

    if (rawModels && typeof rawModels === "object") {
      for (const [modelKey, modelValue] of Object.entries(rawModels)) {
        if (!modelValue || typeof modelValue !== "object") {
          continue;
        }

        const modelId = modelValue.id ?? modelKey;
        const lookupKey = normalizeModelLookupKey(modelId);
        if (!lookupKey) {
          continue;
        }

        const modelName = modelValue.name ?? modelId;

        serializedModels.push([
          lookupKey,
          modelId,
          modelName === modelId ? null : modelName,
          normalizePricingCost(modelValue.cost, exchangeRates),
        ]);
      }
    }

    snapshot.push([
      providerId,
      providerName === providerId ? null : providerName,
      serializedModels,
    ]);
  }

  return snapshot;
}

export function hydratePricingCatalogSnapshot(
  snapshot: SerializedPricingCatalog,
): PricingCatalog {
  const catalog: PricingCatalog = new Map();

  for (const [providerId, providerNameOverride, serializedModels] of snapshot) {
    if (!providerId) {
      continue;
    }

    const modelsByLower = new Map<string, PricingCatalogModel>();

    for (const [
      lookupKey,
      modelId,
      modelNameOverride,
      cost,
    ] of serializedModels) {
      if (!lookupKey || !modelId) {
        continue;
      }

      modelsByLower.set(lookupKey, {
        id: modelId,
        name: modelNameOverride ?? modelId,
        cost,
      });
    }

    catalog.set(providerId, {
      id: providerId,
      name: providerNameOverride ?? providerId,
      modelsByLower,
    });
  }

  return catalog;
}

function hasNonUsdCurrency(
  payload: RawCatalogPayload,
  providerIds: ReadonlySet<string>,
): boolean {
  for (const [providerKey, providerValue] of Object.entries(payload)) {
    if (
      !providerValue ||
      typeof providerValue !== "object" ||
      providerValue.subscription === true
    ) {
      continue;
    }

    const providerId = providerValue.id ?? providerKey;
    if (!providerId || !providerIds.has(providerId)) {
      continue;
    }

    const rawModels = providerValue.models;
    if (!rawModels || typeof rawModels !== "object") {
      continue;
    }

    for (const modelValue of Object.values(rawModels)) {
      if (!modelValue || typeof modelValue !== "object") {
        continue;
      }

      const rawCurrency = modelValue.cost?.currency;
      if (typeof rawCurrency === "string") {
        const normalized = rawCurrency.trim().toUpperCase();
        if (normalized && normalized !== "USD") {
          return true;
        }
      }
    }
  }

  return false;
}

async function fetchExchangeRates(): Promise<Readonly<Record<string, number>>> {
  const merged: Record<string, number> = { ...DEFAULT_PRICING_EXCHANGE_RATES };

  try {
    const response = await fetch(PRIMARY_PRICING_MANIFEST_URL, {
      cache: "no-store",
      signal: AbortSignal.timeout(PRICING_MANIFEST_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      return merged;
    }

    const manifest = (await response.json()) as RawManifestPayload;
    const rawRates =
      manifest?.newapi?.exchangeRates ?? manifest?.exchangeRates ?? null;

    if (rawRates && typeof rawRates === "object") {
      for (const [currency, rate] of Object.entries(rawRates)) {
        const key = currency.trim().toUpperCase();
        if (
          key &&
          typeof rate === "number" &&
          Number.isFinite(rate) &&
          rate > 0
        ) {
          merged[key] = rate;
        }
      }
    }
  } catch {
    // Fall back to default exchange rates if manifest fetch fails.
  }

  return merged;
}

async function fetchPrimaryCatalogSnapshot(): Promise<SerializedPricingCatalog> {
  const response = await fetch(PRIMARY_PRICING_CATALOG_URL, {
    cache: "no-store",
    signal: AbortSignal.timeout(PRICING_CATALOG_FETCH_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(
      `Primary pricing catalog request failed: ${response.status}`,
    );
  }

  const payload = (await response.json()) as RawCatalogPayload;
  const exchangeRates = hasNonUsdCurrency(
    payload,
    OFFICIAL_PRICING_PROVIDER_IDS,
  )
    ? await fetchExchangeRates()
    : DEFAULT_PRICING_EXCHANGE_RATES;

  const snapshot = createPricingCatalogSnapshot(
    payload,
    OFFICIAL_PRICING_PROVIDER_IDS,
    exchangeRates,
  );

  if (snapshot.length === 0) {
    throw new Error("Primary pricing catalog has none of the priced providers");
  }

  return snapshot;
}

async function fetchFallbackCatalogSnapshot(): Promise<SerializedPricingCatalog> {
  const response = await fetch(FALLBACK_PRICING_CATALOG_URL, {
    cache: "no-store",
    signal: AbortSignal.timeout(PRICING_CATALOG_FETCH_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(
      `Fallback pricing catalog request failed: ${response.status}`,
    );
  }

  const payload = (await response.json()) as RawCatalogPayload;
  const snapshot = createPricingCatalogSnapshot(
    payload,
    OFFICIAL_PRICING_PROVIDER_IDS,
  );

  if (snapshot.length === 0) {
    throw new Error(
      "Fallback pricing catalog has none of the priced providers",
    );
  }

  return snapshot;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Fetch and compact the upstream catalog, throwing on any failure.
 *
 * It must throw rather than resolve to nothing: `unstable_cache` stores
 * whatever the callback resolves to, so a `null` would pin the outage for the
 * whole revalidate window, and a failed background refresh would overwrite a
 * good snapshot. A thrown refresh keeps the stale snapshot in service instead.
 */
export async function fetchPricingCatalogSnapshot(): Promise<SerializedPricingCatalog> {
  try {
    return await fetchPrimaryCatalogSnapshot();
  } catch (primaryError) {
    try {
      return await fetchFallbackCatalogSnapshot();
    } catch (fallbackError) {
      throw new Error(
        `Failed to load pricing catalog (${getErrorMessage(primaryError)}; ${getErrorMessage(fallbackError)})`,
      );
    }
  }
}

const getCachedPricingCatalogSnapshot = unstable_cache(
  fetchPricingCatalogSnapshot,
  [PRICING_CATALOG_CACHE_KEY],
  {
    revalidate: PRICING_CATALOG_REVALIDATE_SECONDS,
  },
);

export const getPricingCatalog = cache(
  async (): Promise<PricingCatalog | null> => {
    try {
      return hydratePricingCatalogSnapshot(
        await getCachedPricingCatalogSnapshot(),
      );
    } catch (error) {
      console.error("Failed to load the pricing catalog", { error });
      return null;
    }
  },
);
