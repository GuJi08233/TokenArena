import { unstable_cache } from "next/cache";
import { cache } from "react";

import {
  attachLocalPriceTableToCatalog,
  loadActiveLocalPriceTableEntries,
} from "./model-price-table";
import {
  FALLBACK_CATALOG_PROVIDER_ID,
  FALLBACK_REFERENCE_PROVIDER_IDS,
  OFFICIAL_PRICING_PROVIDER_IDS,
  OFFICIAL_PRICING_PROVIDER_RULES,
} from "./providers";

export const PRIMARY_PRICING_CATALOG_URL =
  "https://basellm.github.io/llm-metadata/api/all.json";
export const PRIMARY_PRICING_MANIFEST_URL =
  "https://basellm.github.io/llm-metadata/api/manifest.json";
export const FALLBACK_PRICING_CATALOG_URL = "https://models.dev/api.json";

export const PRICING_CATALOG_REVALIDATE_SECONDS = 60 * 60;
const PRICING_CATALOG_CACHE_KEY = "pricing-catalog-v7";
const PRICING_CATALOG_FETCH_TIMEOUT_MS = 15_000;
const PRICING_MANIFEST_FETCH_TIMEOUT_MS = 5_000;

const DATE_SNAPSHOT_SUFFIX_PATTERNS = [
  /-expires-on-(?:20\d{2}-?(?:0[1-9]|1[0-2])-?(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/,
  /-20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/,
  /-20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/,
  /-20\d{2}(?:0[1-9]|1[0-2])$/,
  /-(?:0[1-9]|1[0-2])-20\d{2}$/,
  /-2\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/,
  /-(?:(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|2[3-9](?:0[1-9]|1[0-2]))$/,
] as const;

/**
 * Strip a single trailing date-snapshot suffix (e.g. `-1017`, `-0813`,
 * `-20250514`, `-2024-11-20`, `-260915`) while refusing to reduce a model id
 * down to a bare single-segment family prefix.
 */
export function stripDateSnapshotSuffix(candidate: string): string | null {
  for (const pattern of DATE_SNAPSHOT_SUFFIX_PATTERNS) {
    const stripped = candidate.replace(pattern, "");
    if (stripped !== candidate && stripped.includes("-")) {
      return stripped;
    }
  }

  return null;
}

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
  resolvedProviderId?: string;
  resolvedProviderName?: string;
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
        canonical_model_id?: string | null;
        status?: string | null;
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

function extractSnapshotSortDate(value: string): number {
  const ymdDashed = /-20(\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(
    value,
  );
  if (ymdDashed) {
    return Number(`20${ymdDashed[1]}${ymdDashed[2]}${ymdDashed[3]}`);
  }

  const ymdCompact = /-20(\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.exec(
    value,
  );
  if (ymdCompact) {
    return Number(`20${ymdCompact[1]}${ymdCompact[2]}${ymdCompact[3]}`);
  }

  const myDashed = /-(0[1-9]|1[0-2])-(20\d{2})$/.exec(value);
  if (myDashed) {
    return Number(`${myDashed[2]}${myDashed[1]}00`);
  }

  const shortYmd = /-(2\d)(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.exec(value);
  if (shortYmd) {
    return Number(`20${shortYmd[1]}${shortYmd[2]}${shortYmd[3]}`);
  }

  const shortYm = /-(2[3-9])(0[1-9]|1[0-2])$/.exec(value);
  if (shortYm) {
    return Number(`20${shortYm[1]}${shortYm[2]}00`);
  }

  const shortMd = /-(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.exec(value);
  if (shortMd) {
    return Number(`${shortMd[1]}${shortMd[2]}`);
  }

  return 0;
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
    const seenLookupKeys = new Set<string>();
    const rawModels = providerValue.models;

    if (rawModels && typeof rawModels === "object") {
      type ParsedEntry = {
        lookupKey: string;
        modelId: string;
        modelNameOverride: string | null;
        cost: PricingCost | null;
        canonicalKey: string | null;
        deprecated: boolean;
      };

      const parsedEntries: ParsedEntry[] = [];
      const indexByLookupKey = new Map<string, number>();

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
        const modelNameOverride = modelName === modelId ? null : modelName;
        const cost = normalizePricingCost(modelValue.cost, exchangeRates);
        const rawCanonical =
          typeof modelValue.canonical_model_id === "string"
            ? modelValue.canonical_model_id
            : "";
        const canonicalSegment = rawCanonical.includes("/")
          ? (rawCanonical.split("/").at(-1) ?? "")
          : rawCanonical;
        const canonicalKey = normalizeModelLookupKey(canonicalSegment) || null;
        const deprecated = modelValue.status === "deprecated";
        const nextEntry: ParsedEntry = {
          lookupKey,
          modelId,
          modelNameOverride,
          cost,
          canonicalKey,
          deprecated,
        };

        const existingIndex = indexByLookupKey.get(lookupKey);
        if (existingIndex === undefined) {
          indexByLookupKey.set(lookupKey, serializedModels.length);
          serializedModels.push([lookupKey, modelId, modelNameOverride, cost]);
          seenLookupKeys.add(lookupKey);
          parsedEntries.push(nextEntry);
          continue;
        }

        const existingEntry = parsedEntries[existingIndex];
        const shouldReplace =
          existingEntry !== undefined &&
          ((existingEntry.cost === null && cost !== null) ||
            ((existingEntry.cost !== null) === (cost !== null) &&
              existingEntry.deprecated &&
              !deprecated));

        if (shouldReplace) {
          serializedModels[existingIndex] = [
            lookupKey,
            modelId,
            modelNameOverride,
            cost,
          ];
          parsedEntries[existingIndex] = nextEntry;
        }
      }

      // Secondary aliases (canonical_model_id and date-stripped base names)
      // never overwrite an exact catalog model id. Prefer active, priced, and
      // newest snapshot entries when multiple models share an alias.
      const prioritizedEntries = parsedEntries.toSorted((left, right) => {
        const leftPriced = left.cost !== null ? 1 : 0;
        const rightPriced = right.cost !== null ? 1 : 0;
        if (rightPriced !== leftPriced) {
          return rightPriced - leftPriced;
        }

        const leftActive = left.deprecated ? 0 : 1;
        const rightActive = right.deprecated ? 0 : 1;
        if (rightActive !== leftActive) {
          return rightActive - leftActive;
        }

        const leftDate =
          extractSnapshotSortDate(left.lookupKey) ||
          extractSnapshotSortDate(left.canonicalKey ?? "");
        const rightDate =
          extractSnapshotSortDate(right.lookupKey) ||
          extractSnapshotSortDate(right.canonicalKey ?? "");
        if (rightDate !== leftDate) {
          return rightDate - leftDate;
        }

        return right.lookupKey.localeCompare(left.lookupKey);
      });

      const registerAlias = (aliasKey: string | null, entry: ParsedEntry) => {
        if (!aliasKey || seenLookupKeys.has(aliasKey)) {
          return;
        }
        seenLookupKeys.add(aliasKey);
        serializedModels.push([
          aliasKey,
          entry.modelId,
          entry.modelNameOverride,
          entry.cost,
        ]);
      };

      for (const entry of prioritizedEntries) {
        registerAlias(entry.canonicalKey, entry);
      }

      for (const entry of prioritizedEntries) {
        registerAlias(stripDateSnapshotSuffix(entry.lookupKey), entry);
        if (entry.canonicalKey) {
          registerAlias(stripDateSnapshotSuffix(entry.canonicalKey), entry);
        }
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

      const existing = modelsByLower.get(lookupKey);
      if (existing && existing.cost !== null && cost === null) {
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

export function isNonZeroTokenCost(
  cost: PricingCost | null | undefined,
): cost is PricingCost {
  if (!cost) {
    return false;
  }
  return (
    (cost.input ?? 0) > 0 ||
    (cost.output ?? 0) > 0 ||
    (cost.reasoning ?? 0) > 0 ||
    (cost.cache_read ?? 0) > 0 ||
    (cost.cache_write ?? 0) > 0
  );
}

function isPricedUnderOfficialProvider(
  leafKey: string,
  pricedByOfficialProvider: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  const baseKeys = [leafKey];
  const dateStripped = stripDateSnapshotSuffix(leafKey);
  if (dateStripped) {
    baseKeys.push(dateStripped);
  }

  const keysToCheck = new Set<string>(baseKeys);
  for (const key of baseKeys) {
    if (key.startsWith("claude-")) {
      const dashed = key.replace(/(\d)\.(?=\d)/g, "$1-");
      if (dashed !== key) {
        keysToCheck.add(dashed);
      }
    } else if (key.startsWith("deepseek-")) {
      const dotted = key.replace(/^(deepseek-v\d+)-(\d+)(?=-|$)/, "$1.$2");
      if (dotted !== key) {
        keysToCheck.add(dotted);
      }
    }
  }

  const candidateList = Array.from(keysToCheck);
  for (const key of candidateList) {
    const rule = OFFICIAL_PRICING_PROVIDER_RULES.find((r) => r.matches(key));
    if (!rule) {
      continue;
    }
    const providerIds = [rule.providerId, ...(rule.fallbackProviderIds ?? [])];
    for (const providerId of providerIds) {
      const pricedKeys = pricedByOfficialProvider.get(providerId);
      if (pricedKeys && candidateList.some((k) => pricedKeys.has(k))) {
        return true;
      }
    }
    return false;
  }

  return false;
}

/**
 * Extract a compact fallback provider (`__fallback__`) from curated reference
 * catalogs for models that are not priced under their own official provider
 * (e.g., retired official models like `mimo-v2.5-pro`, cross-listed variants
 * like `glm-5.3-prime`, or smaller labs like `nex-n2.6`).
 */
export function extractFallbackPricingProvider(
  payloads: readonly RawCatalogPayload[],
  officialSnapshot: SerializedPricingCatalog,
  exchangeRates: Readonly<
    Record<string, number>
  > = DEFAULT_PRICING_EXCHANGE_RATES,
): SerializedPricingCatalogProvider | null {
  const pricedByOfficialProvider = new Map<string, Set<string>>();
  for (const [providerId, , models] of officialSnapshot) {
    let set = pricedByOfficialProvider.get(providerId);
    if (!set) {
      set = new Set<string>();
      pricedByOfficialProvider.set(providerId, set);
    }
    for (const [lookupKey, , , cost] of models) {
      if (cost !== null) {
        set.add(lookupKey);
      }
    }
  }

  const serializedModels: SerializedPricingCatalogModel[] = [];
  const seenKeys = new Set<string>();

  for (const referenceProviderId of FALLBACK_REFERENCE_PROVIDER_IDS) {
    for (const payload of payloads) {
      const providerValue = payload[referenceProviderId];
      if (
        !providerValue ||
        typeof providerValue !== "object" ||
        providerValue.subscription === true
      ) {
        continue;
      }

      const rawModels = providerValue.models;
      if (!rawModels || typeof rawModels !== "object") {
        continue;
      }

      for (const [modelKey, modelValue] of Object.entries(rawModels)) {
        if (!modelValue || typeof modelValue !== "object") {
          continue;
        }

        const cost = normalizePricingCost(modelValue.cost, exchangeRates);
        if (!isNonZeroTokenCost(cost)) {
          continue;
        }

        const modelId = modelValue.id ?? modelKey;
        const normalizedId = normalizeModelLookupKey(modelId);
        const leafKey = normalizedId.includes("/")
          ? (normalizedId.split("/").at(-1) ?? "")
          : normalizedId;

        if (
          !leafKey ||
          seenKeys.has(leafKey) ||
          isPricedUnderOfficialProvider(leafKey, pricedByOfficialProvider)
        ) {
          continue;
        }

        const modelName = modelValue.name ?? modelId;
        const modelNameOverride = modelName === modelId ? null : modelName;

        seenKeys.add(leafKey);
        serializedModels.push([leafKey, modelId, modelNameOverride, cost]);

        // Mirror dotted Claude versions (e.g. Helicone's `claude-3.7-sonnet`)
        // under their canonical dashed key (`claude-3-7-sonnet`) so dated or
        // dashed Anthropic ids resolve deterministically.
        if (leafKey.startsWith("claude-")) {
          const dashedClaude = leafKey.replace(/(\d)\.(?=\d)/g, "$1-");
          if (
            dashedClaude !== leafKey &&
            !seenKeys.has(dashedClaude) &&
            !isPricedUnderOfficialProvider(
              dashedClaude,
              pricedByOfficialProvider,
            )
          ) {
            seenKeys.add(dashedClaude);
            serializedModels.push([
              dashedClaude,
              modelId,
              modelNameOverride,
              cost,
            ]);
          }
        }

        const dateStripped = stripDateSnapshotSuffix(leafKey);
        if (
          dateStripped &&
          !seenKeys.has(dateStripped) &&
          !isPricedUnderOfficialProvider(dateStripped, pricedByOfficialProvider)
        ) {
          seenKeys.add(dateStripped);
          serializedModels.push([
            dateStripped,
            modelId,
            modelNameOverride,
            cost,
          ]);
        }
      }
    }
  }

  if (serializedModels.length === 0) {
    return null;
  }

  return [FALLBACK_CATALOG_PROVIDER_ID, "Reference Catalog", serializedModels];
}

async function fetchPrimaryCatalogData(): Promise<{
  payload: RawCatalogPayload;
  exchangeRates: Readonly<Record<string, number>>;
  snapshot: SerializedPricingCatalog;
}> {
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

  return { payload, exchangeRates, snapshot };
}

async function fetchFallbackCatalogData(): Promise<{
  payload: RawCatalogPayload;
  snapshot: SerializedPricingCatalog;
}> {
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

  return { payload, snapshot };
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Merge a primary (`llm-metadata`) snapshot with a fallback (`models.dev`)
 * snapshot. Primary entries always win when they already carry a price;
 * fallback entries only fill in missing providers, missing models/aliases, or
 * models whose primary entry has no price (`cost === null`).
 */
export function mergePricingCatalogSnapshots(
  primary: SerializedPricingCatalog,
  fallback: SerializedPricingCatalog,
): SerializedPricingCatalog {
  const merged: Array<{
    providerId: string;
    providerName: string | null;
    models: SerializedPricingCatalogModel[];
    modelIndexByKey: Map<string, number>;
  }> = [];
  const providerById = new Map<string, (typeof merged)[number]>();

  const applySnapshot = (snapshot: SerializedPricingCatalog) => {
    for (const [providerId, providerName, models] of snapshot) {
      if (!providerId) {
        continue;
      }

      let target = providerById.get(providerId);
      if (!target) {
        target = {
          providerId,
          providerName,
          models: [],
          modelIndexByKey: new Map(),
        };
        merged.push(target);
        providerById.set(providerId, target);
      } else if (target.providerName === null && providerName !== null) {
        target.providerName = providerName;
      }

      for (const model of models) {
        const [lookupKey, , , cost] = model;
        if (!lookupKey) {
          continue;
        }

        const existingIndex = target.modelIndexByKey.get(lookupKey);
        if (existingIndex === undefined) {
          target.modelIndexByKey.set(lookupKey, target.models.length);
          target.models.push(model);
          continue;
        }

        const existingModel = target.models[existingIndex];
        if (existingModel && existingModel[3] === null && cost !== null) {
          target.models[existingIndex] = model;
        }
      }
    }
  };

  applySnapshot(primary);
  applySnapshot(fallback);

  return merged.map(({ providerId, providerName, models }) => [
    providerId,
    providerName,
    models,
  ]);
}

/**
 * Fetch and compact the upstream catalogs, throwing only when both fail.
 *
 * Primary (`llm-metadata`) and fallback (`models.dev`) are fetched in parallel
 * and merged with primary taking precedence: any priced entry from
 * `llm-metadata` is kept untouched, while `models.dev` backfills newly released
 * or unpriced models. If one upstream fails, the other snapshot is returned
 * cleanly.
 *
 * It must throw when both fail rather than resolving to nothing:
 * `unstable_cache` stores whatever the callback resolves to, so a `null` would
 * pin the outage for the whole revalidate window, and a failed background
 * refresh would overwrite a good snapshot. A thrown refresh keeps the stale
 * snapshot in service instead.
 */
export async function fetchPricingCatalogSnapshot(): Promise<SerializedPricingCatalog> {
  const [primaryResult, fallbackResult] = await Promise.allSettled([
    fetchPrimaryCatalogData(),
    fetchFallbackCatalogData(),
  ]);

  let officialSnapshot: SerializedPricingCatalog | null = null;
  const payloads: RawCatalogPayload[] = [];
  let exchangeRates: Readonly<Record<string, number>> =
    DEFAULT_PRICING_EXCHANGE_RATES;

  if (
    primaryResult.status === "fulfilled" &&
    fallbackResult.status === "fulfilled"
  ) {
    officialSnapshot = mergePricingCatalogSnapshots(
      primaryResult.value.snapshot,
      fallbackResult.value.snapshot,
    );
    payloads.push(primaryResult.value.payload, fallbackResult.value.payload);
    exchangeRates = primaryResult.value.exchangeRates;
  } else if (primaryResult.status === "fulfilled") {
    officialSnapshot = primaryResult.value.snapshot;
    payloads.push(primaryResult.value.payload);
    exchangeRates = primaryResult.value.exchangeRates;
  } else if (fallbackResult.status === "fulfilled") {
    officialSnapshot = fallbackResult.value.snapshot;
    payloads.push(fallbackResult.value.payload);
  }

  if (!officialSnapshot) {
    throw new Error(
      `Failed to load pricing catalog (${getErrorMessage(primaryResult.status === "rejected" ? primaryResult.reason : "")}; ${getErrorMessage(fallbackResult.status === "rejected" ? fallbackResult.reason : "")})`,
    );
  }

  const fallbackProvider = extractFallbackPricingProvider(
    payloads,
    officialSnapshot,
    exchangeRates,
  );

  return fallbackProvider
    ? [...officialSnapshot, fallbackProvider]
    : officialSnapshot;
}

export const PRICING_CATALOG_FAILURE_COOLDOWN_MS = 60_000;

let pricingCatalogFailureCooldownUntil = 0;
let inflightPricingCatalogLoad: Promise<PricingCatalog | null> | null = null;

/** Reset the in-process upstream failure cooldown (intended for unit tests). */
export function resetPricingCatalogFailureCooldown() {
  pricingCatalogFailureCooldownUntil = 0;
  inflightPricingCatalogLoad = null;
}

const getCachedPricingCatalogSnapshot = unstable_cache(
  fetchPricingCatalogSnapshot,
  [PRICING_CATALOG_CACHE_KEY],
  {
    revalidate: PRICING_CATALOG_REVALIDATE_SECONDS,
  },
);

async function loadPricingCatalogWithCircuitBreaker(): Promise<PricingCatalog | null> {
  if (Date.now() < pricingCatalogFailureCooldownUntil) {
    return null;
  }

  if (inflightPricingCatalogLoad) {
    return inflightPricingCatalogLoad;
  }

  const loadPromise = (async (): Promise<PricingCatalog | null> => {
    try {
      const snapshot = await getCachedPricingCatalogSnapshot();
      pricingCatalogFailureCooldownUntil = 0;
      return hydratePricingCatalogSnapshot(snapshot);
    } catch (error) {
      pricingCatalogFailureCooldownUntil =
        Date.now() + PRICING_CATALOG_FAILURE_COOLDOWN_MS;
      console.error("Failed to load the pricing catalog", { error });
      return null;
    }
  })();

  inflightPricingCatalogLoad = loadPromise;
  return loadPromise.finally(() => {
    if (inflightPricingCatalogLoad === loadPromise) {
      inflightPricingCatalogLoad = null;
    }
  });
}

export const getBasePricingCatalog = cache(
  async (): Promise<PricingCatalog | null> => {
    return loadPricingCatalogWithCircuitBreaker();
  },
);

export const getPricingCatalog = cache(
  async (): Promise<PricingCatalog | null> => {
    const [baseCatalog, localEntries] = await Promise.all([
      loadPricingCatalogWithCircuitBreaker(),
      loadActiveLocalPriceTableEntries(),
    ]);
    return attachLocalPriceTableToCatalog(baseCatalog, localEntries);
  },
);
