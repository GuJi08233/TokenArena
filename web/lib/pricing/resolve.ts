import {
  normalizeModelLookupKey,
  type PricingCatalog,
  type PricingCatalogModel,
  type PricingCost,
  stripDateSnapshotSuffix,
} from "./catalog";
import { OFFICIAL_PRICING_PROVIDER_RULES } from "./providers";

const MODEL_PATH_SEPARATOR = "/";
const MODEL_VARIANT_SEPARATOR = ":";
const CLAUDE_MODEL_PREFIX = "claude-";
const CLAUDE_THINKING_SUFFIX = "-thinking";
const CLAUDE_EFFORT_SUFFIX_PATTERN = /-(?:minimal|low|medium|high|xhigh|max)$/;
const EFFORT_SUFFIX_PATTERN = /-(?:minimal|low|medium|high|xhigh)$/;
const EFFORT_SUFFIX_MODEL_PREFIXES = [
  "gemini-",
  "gpt-",
  "o1-",
  "o3-",
  "o4-",
  "grok-",
  "deepseek-",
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

  for (const candidate of Array.from(seen)) {
    for (const alias of buildClaudeAliases(candidate)) {
      seen.add(alias);
    }
    for (const alias of buildDeepSeekAliases(candidate)) {
      seen.add(alias);
    }
    for (const alias of buildEffortAliases(candidate)) {
      seen.add(alias);
    }
  }

  // Strip trailing date-snapshot suffixes (e.g. `-1017`, `-20250514`,
  // `-2024-11-20`) after exact and effort aliases so a real dated catalog
  // entry always wins before falling back to the base model.
  for (const candidate of Array.from(seen)) {
    const stripped = stripDateSnapshotSuffix(candidate);
    if (stripped) {
      seen.add(stripped);
      for (const alias of buildClaudeAliases(stripped)) {
        seen.add(alias);
      }
      for (const alias of buildDeepSeekAliases(stripped)) {
        seen.add(alias);
      }
      for (const alias of buildEffortAliases(stripped)) {
        seen.add(alias);
      }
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
  const withoutEffort = dashed.replace(CLAUDE_EFFORT_SUFFIX_PATTERN, "");
  const withoutThinking = withoutEffort.endsWith(CLAUDE_THINKING_SUFFIX)
    ? withoutEffort.slice(0, -CLAUDE_THINKING_SUFFIX.length)
    : withoutEffort;
  const base = withoutThinking.replace(CLAUDE_EFFORT_SUFFIX_PATTERN, "");

  return [dashed, withoutEffort, withoutThinking, base].filter(
    (alias) => alias.length > CLAUDE_MODEL_PREFIX.length,
  );
}

/**
 * Strip a single trailing reasoning/thinking effort suffix for model families
 * whose official catalog ids do not encode effort tiers. Exact catalog ids are
 * tried first, and stripping down to a bare family prefix is rejected unless
 * the family id itself is the prefix stem (e.g. `o3-high` -> `o3`).
 */
function buildEffortAliases(candidate: string) {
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

export function resolveOfficialPricingMatch(
  catalog: PricingCatalog | null,
  rawModel: string,
): PricingModelMatch | null {
  if (!catalog) {
    return null;
  }

  const providerIds = resolveOfficialPricingProviderIds(rawModel);
  if (providerIds.length === 0) {
    return null;
  }

  const candidates = buildModelLookupCandidates(rawModel);
  let unpricedFallback: PricingModelMatch | null = null;

  for (const providerId of providerIds) {
    const match = findCatalogModel(catalog, providerId, candidates);
    if (!match) {
      continue;
    }

    const resolved: PricingModelMatch = {
      providerId,
      providerName: match.providerName,
      modelId: match.model.id,
      modelName: match.model.name,
      cost: match.model.cost,
    };

    if (match.model.cost != null) {
      return resolved;
    }

    if (!unpricedFallback) {
      unpricedFallback = resolved;
    }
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
