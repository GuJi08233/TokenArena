import {
  normalizeModelLookupKey,
  type PricingCatalog,
  type PricingCatalogModel,
  type PricingCost,
  stripDateSnapshotSuffix,
} from "./catalog";
import {
  FALLBACK_CATALOG_PROVIDER_ID,
  LOCAL_PRICE_TABLE_PROVIDER_ID,
  MANUAL_PRICE_TABLE_PROVIDER_ID,
  OFFICIAL_PRICING_PROVIDER_RULES,
} from "./providers";

const MODEL_PATH_SEPARATOR = "/";
const MODEL_VARIANT_SEPARATOR = ":";
const BRACKET_TAG_PATTERN = /\[[^\]]+\]/g;
const PAREN_MODIFIER_TAG_PATTERN =
  /\((?:minimal|low|medium|high|xhigh|max|auto|thinking|reasoning|\d+)\)/gi;
const CLAUDE_MODEL_PREFIX = "claude-";
const CLAUDE_THINKING_SUFFIX = "-thinking";
const CLAUDE_EFFORT_SUFFIX_PATTERN = /-(?:minimal|low|medium|high|xhigh|max)$/;
const CLAUDE_SWAPPED_ORDER_PATTERN =
  /^claude-(\d+(?:-\d+)?)-(opus|sonnet|haiku|fable)(?=-|$)(.*)$/;
const GEMINI_MODEL_PREFIX = "gemini-";
const GEMINI_MODIFIER_SUFFIX_PATTERN =
  /-(?:tiered|minimal|low|medium|high|xhigh)$/;
const EFFORT_SUFFIX_PATTERN = /-(?:minimal|low|medium|high|xhigh)$/;
const DEEPSEEK_MAX_EFFORT_SUFFIX = "-max";
const EFFORT_SUFFIX_MODEL_PREFIXES = [
  "gemini-",
  "gpt-",
  "o1-",
  "o3-",
  "o4-",
  "grok-",
  "deepseek-",
  "glm-",
  "kimi-",
  "minimax-",
  "mimo-",
  "step-",
  "doubao-",
];
const RELAY_CHANNEL_SUFFIX_PATTERN = /-(?:free|uncensored)$/;
const RELAY_CHANNEL_SUFFIX_MODEL_PREFIXES = [
  ...EFFORT_SUFFIX_MODEL_PREFIXES,
  "claude-",
  "glm-",
  "kimi-",
  "qwen",
  "minimax-",
  "step-",
  "mimo-",
  "doubao-",
  "mistral-",
];
const DEEPSEEK_MODEL_PREFIX = "deepseek-";
const DEEPSEEK_DASHED_VERSION_PATTERN = /^(deepseek-v\d+)-(\d+)(?=-|$)/;
const BARE_BASE_ALLOWED_PREFIXES = new Set(["o1-", "o3-", "o4-"]);
const VERSION_DOT_PATTERN = /(\d)\.(?=\d)/g;

export type PricingModelMatch = {
  providerId: string;
  providerName: string;
  modelId: string;
  modelName: string;
  cost: PricingCost | null;
};

export type PricingProviderMatch = {
  providerId: string;
  providerName: string;
};

export type CostEstimate = {
  totalUsd: number;
  inputUsd: number;
  outputUsd: number;
  reasoningUsd: number;
  cacheUsd: number;
  cacheCreationUsd: number;
};

function _unique(values: string[]) {
  return Array.from(new Set(values.filter(Boolean)));
}

export function buildModelLookupCandidates(rawModel: string) {
  const normalized = normalizeModelLookupKey(rawModel);
  if (!normalized) {
    return [];
  }

  const candidates = [normalized];
  const lastSegment = normalized.includes(MODEL_PATH_SEPARATOR)
    ? (normalized.split(MODEL_PATH_SEPARATOR).at(-1) ?? "")
    : "";

  if (lastSegment) {
    candidates.push(lastSegment);
  }

  const seen = new Set<string>(candidates.filter(Boolean));

  const values = [normalized, lastSegment].filter((v) =>
    v?.includes(MODEL_VARIANT_SEPARATOR),
  );

  // Try pre-colon stems first so trailing variants (`claude-sonnet:thinking`)
  // win before provider-prefixed colon ids (`poco:grok-4.20`, `openai:gpt-5`).
  for (const value of values) {
    const colonIndex = value.indexOf(MODEL_VARIANT_SEPARATOR);
    const beforeColon = colonIndex > 0 ? value.slice(0, colonIndex) : "";
    if (beforeColon) {
      seen.add(beforeColon);
    }
  }

  for (const value of values) {
    const colonIndex = value.indexOf(MODEL_VARIANT_SEPARATOR);
    const afterColon = colonIndex >= 0 ? value.slice(colonIndex + 1) : "";
    if (!afterColon) {
      continue;
    }

    seen.add(afterColon);

    const afterColonLastSegment = afterColon.includes(MODEL_PATH_SEPARATOR)
      ? (afterColon.split(MODEL_PATH_SEPARATOR).at(-1) ?? "")
      : "";
    if (afterColonLastSegment) {
      seen.add(afterColonLastSegment);
    }

    for (const nested of [afterColon, afterColonLastSegment]) {
      const nestedColon = nested.indexOf(MODEL_VARIANT_SEPARATOR);
      if (nestedColon > 0) {
        seen.add(nested.slice(0, nestedColon));
      }
    }
  }

  // Strip inline/trailing bracketed metadata tags (e.g. `deepseek-v4-pro[1m]`)
  // and parenthetical effort/routing tags (e.g. `gpt-5.5(high)`,
  // `gemini-3-pro-preview(auto)`) after exact candidates so a literal catalog
  // id still wins first.
  for (const candidate of Array.from(seen)) {
    if (candidate.includes("[") && candidate.includes("]")) {
      const withoutBrackets = candidate.replace(BRACKET_TAG_PATTERN, "").trim();
      if (withoutBrackets) {
        seen.add(withoutBrackets);
      }
    }
    if (candidate.includes("(") && candidate.includes(")")) {
      const withoutParens = candidate
        .replace(PAREN_MODIFIER_TAG_PATTERN, "")
        .trim();
      if (withoutParens && withoutParens !== candidate) {
        seen.add(withoutParens);
      }
    }
  }

  // Normalize internal whitespace runs into hyphens (e.g. `deepseek v4.1 flash`
  // -> `deepseek-v4.1-flash`, `glm 5.4` -> `glm-5.4`) after exact candidates so
  // literal catalog ids still win first.
  for (const candidate of Array.from(seen)) {
    if (/\s/.test(candidate)) {
      const hyphenated = candidate.replace(/\s+/g, "-");
      if (hyphenated) {
        seen.add(hyphenated);
      }
    }
  }

  const addFamilyAliases = (candidate: string) => {
    for (const alias of buildClaudeAliases(candidate)) {
      seen.add(alias);
    }
    for (const alias of buildDeepSeekAliases(candidate)) {
      seen.add(alias);
    }
    for (const alias of buildEffortAliases(candidate)) {
      seen.add(alias);
    }
    for (const alias of buildRelayChannelAliases(candidate)) {
      seen.add(alias);
    }
  };

  for (const candidate of Array.from(seen)) {
    addFamilyAliases(candidate);
  }

  // Run one more pass over newly generated aliases (e.g. DeepSeek dashed
  // version + `-uncensored` -> dotted version -> stripped `-uncensored`).
  for (const candidate of Array.from(seen)) {
    addFamilyAliases(candidate);
  }

  // Strip trailing date-snapshot suffixes (e.g. `-1017`, `-20250514`,
  // `-2024-11-20`) after exact and effort aliases so a real dated catalog
  // entry always wins before falling back to the base model.
  for (const candidate of Array.from(seen)) {
    const stripped = stripDateSnapshotSuffix(candidate);
    if (stripped) {
      seen.add(stripped);
      addFamilyAliases(stripped);
    }
  }

  return Array.from(seen);
}

/**
 * Some routers spell DeepSeek minor versions with dashes (`deepseek-v4-1-flash`)
 * instead of dots (`deepseek-v4.1-flash`). Try the exact name first, then the
 * dotted version alias.
 */
function buildDeepSeekAliases(candidate: string) {
  if (!candidate.startsWith(DEEPSEEK_MODEL_PREFIX)) {
    return [];
  }

  const dotted = candidate.replace(DEEPSEEK_DASHED_VERSION_PATTERN, "$1.$2");
  return dotted !== candidate ? [dotted] : [];
}

/**
 * Official Claude ids spell versions with dashes, but routers such as
 * OpenRouter report `claude-opus-4.6`, and some proxies or CLIs append
 * `-thinking` or an effort tier (e.g. `-high`, `-xhigh`) to the same model at
 * the same price. The aliases come after the exact names so a real catalog id
 * always wins.
 */
function buildClaudeAliases(candidate: string) {
  if (!candidate.startsWith(CLAUDE_MODEL_PREFIX)) {
    return [];
  }

  const dashed = candidate.replace(VERSION_DOT_PATTERN, "$1-");
  const swapped = dashed.replace(
    CLAUDE_SWAPPED_ORDER_PATTERN,
    "claude-$2-$1$3",
  );
  const stems = swapped !== dashed ? [dashed, swapped] : [dashed];
  const aliases: string[] = [];

  for (const stem of stems) {
    const withoutEffort = stem.replace(CLAUDE_EFFORT_SUFFIX_PATTERN, "");
    const withoutThinking = withoutEffort.endsWith(CLAUDE_THINKING_SUFFIX)
      ? withoutEffort.slice(0, -CLAUDE_THINKING_SUFFIX.length)
      : withoutEffort;
    const base = withoutThinking.replace(CLAUDE_EFFORT_SUFFIX_PATTERN, "");
    aliases.push(stem, withoutEffort, withoutThinking, base);
  }

  return aliases.filter((alias) => alias.length > CLAUDE_MODEL_PREFIX.length);
}

/**
 * Strip trailing reasoning/thinking effort suffixes (and `-tiered` on Gemini
 * models such as `gemini-4-hydrogen-tiered-high`) for model families whose
 * official catalog ids do not encode those modifiers. Exact catalog ids are
 * tried first, and stripping down to a bare family prefix is rejected unless
 * the family id itself is the prefix stem (e.g. `o3-high` -> `o3`).
 */
function buildEffortAliases(candidate: string) {
  if (candidate.startsWith(GEMINI_MODEL_PREFIX)) {
    const aliases: string[] = [];
    let current = candidate;
    for (let pass = 0; pass < 3; pass += 1) {
      const next = current.replace(GEMINI_MODIFIER_SUFFIX_PATTERN, "");
      if (next === current || next.length <= GEMINI_MODEL_PREFIX.length) {
        break;
      }
      aliases.push(next);
      current = next;
    }
    return aliases;
  }

  if (
    candidate.startsWith(DEEPSEEK_MODEL_PREFIX) &&
    candidate.endsWith(DEEPSEEK_MAX_EFFORT_SUFFIX)
  ) {
    const base = candidate.slice(0, -DEEPSEEK_MAX_EFFORT_SUFFIX.length);
    // Only strip `-max` after an explicit DeepSeek version/tier segment (e.g.
    // `deepseek-v4-pro-max` -> `deepseek-v4-pro`, `deepseek-v4-flash-max` ->
    // `deepseek-v4-flash`), never reducing `deepseek-max` down to `deepseek`.
    if (
      base.length > DEEPSEEK_MODEL_PREFIX.length &&
      base.includes("-", DEEPSEEK_MODEL_PREFIX.length)
    ) {
      return [base];
    }
  }

  const prefix = EFFORT_SUFFIX_MODEL_PREFIXES.find((item) =>
    candidate.startsWith(item),
  );
  if (!prefix) {
    return [];
  }

  const base = candidate.replace(EFFORT_SUFFIX_PATTERN, "");
  if (base === candidate) {
    return [];
  }

  const allowsBareStem =
    BARE_BASE_ALLOWED_PREFIXES.has(prefix) && base === prefix.slice(0, -1);
  if (base.length <= prefix.length && !allowsBareStem) {
    return [];
  }

  return [base];
}

/**
 * Strip non-pricing relay/channel suffixes (`-free`, `-uncensored`) appended
 * by third-party proxies while preserving bare family prefixes and never
 * touching model-tier words (`-pro`, `-flash`, `-thinking`, `-medium`, `-max`).
 */
function buildRelayChannelAliases(candidate: string) {
  const prefix = RELAY_CHANNEL_SUFFIX_MODEL_PREFIXES.find((item) =>
    candidate.startsWith(item),
  );
  if (!prefix) {
    return [];
  }

  const aliases: string[] = [];
  let current = candidate;
  for (let pass = 0; pass < 2; pass += 1) {
    const next = current.replace(RELAY_CHANNEL_SUFFIX_PATTERN, "");
    if (next === current || next.length <= prefix.length) {
      break;
    }
    aliases.push(next);
    current = next;
  }

  return aliases;
}

export function resolveOfficialPricingProviderIds(rawModel: string): string[] {
  const candidates = buildModelLookupCandidates(rawModel);

  for (const candidate of candidates) {
    for (const rule of OFFICIAL_PRICING_PROVIDER_RULES) {
      if (rule.matches(candidate)) {
        return [rule.providerId, ...(rule.fallbackProviderIds ?? [])];
      }
    }
  }

  return [];
}

export function resolveOfficialPricingProviderId(rawModel: string) {
  return resolveOfficialPricingProviderIds(rawModel)[0] ?? null;
}

export function resolveOfficialPricingProvider(
  catalog: PricingCatalog | null,
  rawModel: string,
): PricingProviderMatch | null {
  if (!catalog) {
    return null;
  }

  for (const providerId of resolveOfficialPricingProviderIds(rawModel)) {
    const provider = catalog.get(providerId);
    if (provider) {
      return {
        providerId,
        providerName: provider.name,
      };
    }
  }

  const normalized = normalizeModelLookupKey(rawModel);
  if (normalized) {
    for (const bucketId of [
      MANUAL_PRICE_TABLE_PROVIDER_ID,
      LOCAL_PRICE_TABLE_PROVIDER_ID,
    ]) {
      const entry = catalog.get(bucketId)?.modelsByLower.get(normalized);
      if (entry?.resolvedProviderId) {
        return {
          providerId: entry.resolvedProviderId,
          providerName:
            entry.resolvedProviderName ??
            catalog.get(entry.resolvedProviderId)?.name ??
            entry.resolvedProviderId,
        };
      }
    }
  }

  return null;
}

function findCatalogModel(
  catalog: PricingCatalog,
  providerId: string,
  candidates: string[],
): { providerName: string; model: PricingCatalogModel } | null {
  const provider = catalog.get(providerId);
  if (!provider) {
    return null;
  }

  let unpricedFallback: {
    providerName: string;
    model: PricingCatalogModel;
  } | null = null;

  for (const candidate of candidates) {
    const model = provider.modelsByLower.get(candidate);
    if (!model) {
      continue;
    }

    if (model.cost != null) {
      return {
        providerName: provider.name,
        model,
      };
    }

    if (!unpricedFallback) {
      unpricedFallback = {
        providerName: provider.name,
        model,
      };
    }
  }

  return unpricedFallback;
}

function toResolvedPricingMatch(
  providerId: string,
  providerName: string,
  model: PricingCatalogModel,
): PricingModelMatch {
  return {
    providerId: model.resolvedProviderId ?? providerId,
    providerName: model.resolvedProviderName ?? providerName,
    modelId: model.id,
    modelName: model.name,
    cost: model.cost,
  };
}

export function resolveOfficialPricingMatch(
  catalog: PricingCatalog | null,
  rawModel: string,
): PricingModelMatch | null {
  if (!catalog) {
    return null;
  }

  const normalized = normalizeModelLookupKey(rawModel);
  if (!normalized) {
    return null;
  }

  // 1. Admin manual overrides always take highest precedence.
  const manualProvider = catalog.get(MANUAL_PRICE_TABLE_PROVIDER_ID);
  const manualEntry = manualProvider?.modelsByLower.get(normalized);
  if (manualEntry?.cost != null) {
    return toResolvedPricingMatch(
      MANUAL_PRICE_TABLE_PROVIDER_ID,
      manualProvider?.name ?? "Manual Override",
      manualEntry,
    );
  }

  const candidates = buildModelLookupCandidates(rawModel);
  const providerIds = resolveOfficialPricingProviderIds(rawModel);
  let unpricedFallback: PricingModelMatch | null = null;

  // 2. Official provider pricing (with deterministic alias expansion).
  for (const providerId of providerIds) {
    const match = findCatalogModel(catalog, providerId, candidates);
    if (!match) {
      continue;
    }

    const resolved = toResolvedPricingMatch(
      providerId,
      match.providerName,
      match.model,
    );

    if (match.model.cost != null) {
      return resolved;
    }

    if (!unpricedFallback) {
      unpricedFallback = resolved;
    }
  }

  // 3. Curated reference fallback catalog (`__fallback__`) for retired or
  // cross-listed models absent from their official provider.
  const fallbackMatch = findCatalogModel(
    catalog,
    FALLBACK_CATALOG_PROVIDER_ID,
    candidates,
  );
  if (fallbackMatch?.model.cost != null) {
    return toResolvedPricingMatch(
      FALLBACK_CATALOG_PROVIDER_ID,
      fallbackMatch.providerName,
      fallbackMatch.model,
    );
  }

  // 4. Persistent local price table (`__local_table__`: jev-resolved & cached
  // snapshots).
  const localProvider = catalog.get(LOCAL_PRICE_TABLE_PROVIDER_ID);
  const localEntry = localProvider?.modelsByLower.get(normalized);
  if (localEntry?.cost != null) {
    return toResolvedPricingMatch(
      LOCAL_PRICE_TABLE_PROVIDER_ID,
      localProvider?.name ?? "Cached Price Table",
      localEntry,
    );
  }

  return unpricedFallback;
}

export function estimateCostUsd(
  input: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cachedTokens: number;
    cacheCreationTokens?: number;
  },
  cost: PricingCost | null | undefined,
): CostEstimate | null {
  if (!cost) {
    return null;
  }

  const inputUsd = (input.inputTokens / 1_000_000) * (cost.input ?? 0);
  const outputUsd = (input.outputTokens / 1_000_000) * (cost.output ?? 0);
  const reasoningUsd =
    (input.reasoningTokens / 1_000_000) * (cost.reasoning ?? cost.output ?? 0);
  const cacheUsd = (input.cachedTokens / 1_000_000) * (cost.cache_read ?? 0);
  // 缓存写入单独计价；目录缺失写入价时保守使用输入价。
  const cacheCreationUsd =
    ((input.cacheCreationTokens ?? 0) / 1_000_000) *
    (cost.cache_write ?? cost.input ?? 0);

  return {
    totalUsd: inputUsd + outputUsd + reasoningUsd + cacheUsd + cacheCreationUsd,
    inputUsd,
    outputUsd,
    reasoningUsd,
    cacheUsd,
    cacheCreationUsd,
  };
}
