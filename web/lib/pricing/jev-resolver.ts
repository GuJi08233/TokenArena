import { invalidateLeaderboardSnapshots } from "@/lib/leaderboard/aggregates";
import { prisma } from "@/lib/prisma";
import { getRuntimeSettings } from "@/lib/system-settings";
import type { ingestRequestSchema } from "@/lib/usage/contracts";
import {
  getBasePricingCatalog,
  isNonZeroTokenCost,
  normalizeModelLookupKey,
  type PricingCatalog,
  type PricingCost,
  stripDateSnapshotSuffix,
} from "./catalog";
import {
  MATCHED_CACHE_TTL_MS,
  UNMATCHED_CACHE_TTL_MS,
  upsertModelPricingCacheEntry,
} from "./model-price-table";
import {
  FALLBACK_CATALOG_PROVIDER_ID,
  LOCAL_PRICE_TABLE_PROVIDER_ID,
  MANUAL_PRICE_TABLE_PROVIDER_ID,
} from "./providers";
import {
  resolveOfficialPricingMatch,
  resolveOfficialPricingProviderIds,
} from "./resolve";

export type PricingAiConfig = {
  apiBaseUrl: string;
  apiKey: string;
  models: string[];
  minConfidence: number;
  minVotes?: number;
  timeoutMs?: number;
};

export type RankedCatalogCandidate = {
  key: string;
  providerId: string;
  providerName: string;
  modelId: string;
  modelName: string;
  cost: PricingCost;
  score: number;
};

export type PricingAiSingleModelResult = {
  model: string;
  ok: boolean;
  latencyMs: number;
  choice: string;
  probability: number;
  shouldMapProb: number;
  votedCandidateKey: string | null;
  error?: string;
};

export type JevPricingEvaluationResult = {
  ok: boolean;
  matched: RankedCatalogCandidate | null;
  confidence: number;
  shouldMapProb: number;
  votes: number;
  requiredVotes: number;
  succeededModels: number;
  failedModels: number;
  modelResults: PricingAiSingleModelResult[];
  error?: string;
};

export type PricingAiConnectionTestResult = {
  model: string;
  ok: boolean;
  status: number | null;
  latencyMs: number;
  error?: string;
};

export type ResolveAndCacheModelsSummary = {
  scanned: number;
  matchedByCatalog: number;
  matchedByJev: number;
  unmatched: number;
  skippedCached: number;
  skippedAiDisabled: number;
  errors: number;
};

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_CONCURRENCY = 4;
const MIN_CANDIDATE_SCORE = 0.15;
const MIN_SHOULD_MAP_PROB = 0.5;
const SKIPPED_PLACEHOLDER_MODELS = new Set(["", "unknown", "none", "null"]);
// Pure vendor prefixes that precede a distinct model name in cross-listed
// catalog ids (never strip model-family prefixes like `kimi-`, `minimax-`,
// `deepseek-`, or `qwen-`).
const PURE_VENDOR_PREFIX_PATTERN =
  /^(?:openai|anthropic|google|zai-org|z-ai|zai|zhipu|zhipuai|moonshotai|moonshot|alibaba|mistralai|xai|x-ai|xiaomi|meta|volcengine|perplexity|cohere|stepfun|vanchin|nvidia)-/;
// Third-party derivative/finetune/speed-markup tags in `__fallback__` that
// fragment softmax probability mass for normal official models unless the raw
// model explicitly names the same derivative.
const FALLBACK_DERIVATIVE_NOISE_PATTERN =
  /(?:uncensored|abliterated|heretic|derestricted|distilled|ultrafast|splituntied|lossless|-rp\b|\brp-|^~)/i;
const FALLBACK_PACKAGING_SUFFIX_PATTERN =
  /-(?:(?:non-)?reasoning|instruct|instant|turbo|fp8|it)(?=-|$)/g;
const INLINE_WRAPPER_TAG_PATTERN = /\[[^\]]*\]|\([^)]*\)/g;

const BRAND_PROVIDER_HINTS: ReadonlyArray<{
  token: string;
  providerIds: readonly string[];
}> = [
  { token: "claude", providerIds: ["anthropic"] },
  { token: "sonnet", providerIds: ["anthropic"] },
  { token: "opus", providerIds: ["anthropic"] },
  { token: "haiku", providerIds: ["anthropic"] },
  { token: "fable", providerIds: ["anthropic"] },
  { token: "gpt", providerIds: ["openai"] },
  { token: "gemini", providerIds: ["google"] },
  { token: "deepseek", providerIds: ["deepseek"] },
  { token: "glm", providerIds: ["zai", "zhipuai"] },
  { token: "kimi", providerIds: ["moonshotai", "moonshotai-cn"] },
  { token: "qwen", providerIds: ["alibaba", "alibaba-cn"] },
  { token: "qwq", providerIds: ["alibaba", "alibaba-cn"] },
  { token: "minimax", providerIds: ["minimax", "minimax-cn"] },
  { token: "mimo", providerIds: ["xiaomi"] },
  { token: "grok", providerIds: ["xai"] },
  { token: "step", providerIds: ["stepfun-ai", "stepfun"] },
  { token: "mistral", providerIds: ["mistral"] },
  { token: "codestral", providerIds: ["mistral"] },
  { token: "doubao", providerIds: ["volcengine"] },
  { token: "muse", providerIds: ["meta"] },
  { token: "sonar", providerIds: ["perplexity"] },
  { token: "command", providerIds: ["cohere"] },
];

const PING_QUESTIONS = {
  ping: {
    type: "noul" as const,
    instructions: "Does the state indicate status ok?",
    criteria: {
      true: "The state indicates status ok.",
      false: "The state indicates an error.",
    },
  },
} as const;

const inflightModelResolutions = new Map<string, Promise<void>>();

function buildSystemOneUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/v1/systemone")) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/systemone`;
  }
  return `${trimmed}/v1/systemone`;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function toCompactAlnum(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function tokenizeModelName(value: string): string[] {
  const lower = value.toLowerCase();
  const baseTokens = lower.split(/[^a-z0-9]+/).filter(Boolean);
  const expanded = new Set<string>();

  for (const token of baseTokens) {
    expanded.add(token);
    // Split letter/digit boundaries so `xopglm52` yields `xopglm` and `52`,
    // and `v41` yields `v` and `41`.
    const boundaryParts = token.match(/[a-z]+|\d+/g);
    if (boundaryParts && boundaryParts.length > 1) {
      for (const part of boundaryParts) {
        expanded.add(part);
      }
    }
  }

  return Array.from(expanded);
}

function buildTrigrams(compact: string): Set<string> {
  const result = new Set<string>();
  if (compact.length < 3) {
    if (compact) result.add(compact);
    return result;
  }
  for (let i = 0; i <= compact.length - 3; i += 1) {
    result.add(compact.slice(i, i + 3));
  }
  return result;
}

function diceSimilarity(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) {
    return 0;
  }
  let overlap = 0;
  for (const item of left) {
    if (right.has(item)) {
      overlap += 1;
    }
  }
  return (2 * overlap) / (left.size + right.size);
}

function extractAnswerMap(payload: unknown): Map<string, unknown> {
  const map = new Map<string, unknown>();
  const root = asRecord(payload);
  if (!root) {
    return map;
  }

  for (const container of [
    root.answers,
    root.results,
    root.outputs,
    root.data,
  ]) {
    if (Array.isArray(container)) {
      for (const item of container) {
        const rec = asRecord(item);
        if (!rec) continue;
        const name =
          typeof rec.name === "string"
            ? rec.name
            : typeof rec.question_name === "string"
              ? rec.question_name
              : typeof rec.id === "string"
                ? rec.id
                : null;
        if (name) {
          map.set(name, rec);
        }
      }
      if (map.size > 0) return map;
    } else {
      const rec = asRecord(container);
      if (rec) {
        for (const [key, value] of Object.entries(rec)) {
          map.set(key, value);
        }
        if (map.size > 0) return map;
      }
    }
  }

  for (const key of ["matched_model", "should_map"]) {
    if (key in root) {
      map.set(key, root[key]);
    }
  }

  return map;
}

function parseChoiceAnswer(
  raw: unknown,
  validChoices: ReadonlySet<string>,
): { choice: string; probability: number } {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return {
      choice: validChoices.has(trimmed) ? trimmed : "NONE",
      probability: validChoices.has(trimmed) ? 1 : 0,
    };
  }

  const rec = asRecord(raw);
  if (!rec) {
    return { choice: "NONE", probability: 0 };
  }

  let selected: string | null = null;
  for (const field of ["choice", "value", "answer", "label", "prediction"]) {
    const candidate = rec[field];
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (validChoices.has(trimmed)) {
        selected = trimmed;
        break;
      }
    }
  }

  const probs = asRecord(rec.probabilities) ?? asRecord(rec.probs);
  if (!selected && probs) {
    let bestKey = "NONE";
    let bestProb = -1;
    for (const [key, value] of Object.entries(probs)) {
      if (
        validChoices.has(key) &&
        typeof value === "number" &&
        value > bestProb
      ) {
        bestProb = value;
        bestKey = key;
      }
    }
    selected = bestKey;
  }

  if (!selected) {
    return { choice: "NONE", probability: 0 };
  }

  const probFromMap =
    probs && typeof probs[selected] === "number"
      ? (probs[selected] as number)
      : null;
  const confidenceVal =
    typeof rec.confidence === "number"
      ? rec.confidence
      : typeof rec.probability === "number"
        ? rec.probability
        : null;

  const probability = clamp(probFromMap ?? confidenceVal ?? 0, 0, 1);
  return { choice: selected, probability };
}

function parseNoulProbability(raw: unknown): number {
  if (typeof raw === "number") return clamp(raw, 0, 1);
  if (typeof raw === "boolean") return raw ? 1 : 0;
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "true") return 1;
    if (lower === "false") return 0;
    const n = Number(lower);
    return Number.isFinite(n) ? clamp(n, 0, 1) : 0;
  }

  const rec = asRecord(raw);
  if (!rec) return 0;
  if (typeof rec.noul === "number") return clamp(rec.noul, 0, 1);

  const probs =
    asRecord(rec.probabilities) ??
    asRecord(rec.probs) ??
    asRecord(rec.distribution);
  if (probs) {
    const trueProb = probs.true ?? probs.True ?? probs.TRUE ?? probs["1"];
    if (typeof trueProb === "number") return clamp(trueProb, 0, 1);
    const falseProb = probs.false ?? probs.False ?? probs.FALSE ?? probs["0"];
    if (typeof falseProb === "number") return clamp(1 - falseProb, 0, 1);
  }

  if (typeof rec.probability === "number") return clamp(rec.probability, 0, 1);
  return 0;
}

function extractCanonicalLeaf(modelId: string): string {
  const normalized = normalizeModelLookupKey(modelId);
  const leaf = normalized.includes("/")
    ? (normalized.split("/").at(-1) ?? normalized)
    : normalized;
  return leaf.replace(PURE_VENDOR_PREFIX_PATTERN, "");
}

function buildCanonicalDedupeStem(modelId: string): string {
  const leaf = extractCanonicalLeaf(modelId);
  const beforeColon = leaf.includes(":")
    ? leaf.slice(0, leaf.indexOf(":"))
    : leaf;
  const withoutDate = stripDateSnapshotSuffix(beforeColon) ?? beforeColon;
  const cleaned = withoutDate.replace(/-ga$/, "");
  return toCompactAlnum(cleaned);
}

/**
 * Determine how authoritative `(providerId, modelId)` is as a canonical price
 * source for AI matching:
 *  3 = primary official owner (e.g. `zai` for `glm-5.2`)
 *  2 = secondary/regional official owner (e.g. `zhipuai`, `moonshotai-cn`) or
 *      an official provider's unlisted own prefix
 *  1 = third-party reseller listing hosted inside another lab's official
 *      provider (e.g. `alibaba-cn/deepseek-v4.1-flash`, `volcengine/glm-5-2-*`)
 *  0 = `__fallback__` reference catalog
 */
function getProviderAuthorityTier(providerId: string, modelId: string): number {
  if (providerId === FALLBACK_CATALOG_PROVIDER_ID) {
    return 0;
  }
  const leaf = extractCanonicalLeaf(modelId);
  const owners = resolveOfficialPricingProviderIds(leaf);
  if (owners.length === 0) {
    return 2;
  }
  if (owners[0] === providerId) {
    return 3;
  }
  if (owners.includes(providerId)) {
    return 2;
  }
  return 1;
}

function isNoisyFallbackCandidate(
  catalog: PricingCatalog,
  modelId: string,
  modelLeaf: string,
  cleanedRawLeaf: string,
): boolean {
  if (
    modelId.startsWith("~") ||
    FALLBACK_DERIVATIVE_NOISE_PATTERN.test(modelLeaf)
  ) {
    const rawRequestsSameDerivative =
      (modelLeaf.includes("uncensored") &&
        cleanedRawLeaf.includes("uncensored")) ||
      (modelLeaf.includes("abliterated") &&
        cleanedRawLeaf.includes("abliterated")) ||
      (modelLeaf.includes("heretic") && cleanedRawLeaf.includes("heretic"));
    if (!rawRequestsSameDerivative) {
      return true;
    }
  }

  // Skip third-party `-fast` reseller markups (e.g. `deepseek-v4-flash-0731-fast`)
  // when the raw model does not request `-fast` and the underlying model is
  // already priced under its official provider.
  if (modelLeaf.endsWith("-fast") && !cleanedRawLeaf.includes("fast")) {
    const withoutFast = modelLeaf.slice(0, -"-fast".length);
    const base = stripDateSnapshotSuffix(withoutFast) ?? withoutFast;
    const officialMatch = resolveOfficialPricingMatch(catalog, base);
    if (
      officialMatch &&
      officialMatch.providerId !== FALLBACK_CATALOG_PROVIDER_ID &&
      isNonZeroTokenCost(officialMatch.cost)
    ) {
      return true;
    }
  }

  return false;
}

function buildFallbackPackagingStem(modelId: string): string {
  const leaf = extractCanonicalLeaf(modelId);
  const beforeColon = leaf.includes(":")
    ? leaf.slice(0, leaf.indexOf(":"))
    : leaf;
  const withoutDate = stripDateSnapshotSuffix(beforeColon) ?? beforeColon;
  const stripped = withoutDate
    .replace(FALLBACK_PACKAGING_SUFFIX_PATTERN, "")
    .replace(/-ga$/, "");
  return toCompactAlnum(stripped);
}

/**
 * Retrieve the top-K most lexically plausible, deduplicated priced catalog
 * models for an unrecognized raw model string so decision models can make a
 * bounded, calibrated multiple-choice decision without probability mass being
 * split across duplicate regional/reseller copies of the same model.
 *
 * Returns `[]` immediately for empty, `unknown`, or non-Latin/non-digit custom
 * names (e.g. `"安魂"`) to avoid wasted API calls.
 */
export function rankCatalogCandidatesForRawModel(
  catalog: PricingCatalog | null,
  rawModel: string,
  limit = 8,
): RankedCatalogCandidate[] {
  if (!catalog) {
    return [];
  }

  const normalized = normalizeModelLookupKey(rawModel);
  if (
    !normalized ||
    SKIPPED_PLACEHOLDER_MODELS.has(normalized) ||
    !/[a-z0-9]/i.test(normalized)
  ) {
    return [];
  }

  const rawLeaf = normalized.includes("/")
    ? (normalized.split("/").at(-1) ?? normalized)
    : normalized;
  const strippedLeaf = rawLeaf
    .replace(INLINE_WRAPPER_TAG_PATTERN, " ")
    .replace(/\s+/g, " ")
    .trim();
  const leaf = strippedLeaf || rawLeaf;
  const compactRaw = toCompactAlnum(leaf);
  if (!compactRaw) {
    return [];
  }

  const rawTokens = new Set(tokenizeModelName(leaf));
  const rawTrigrams = buildTrigrams(compactRaw);

  const hintedProviders = new Set<string>();
  for (const hint of BRAND_PROVIDER_HINTS) {
    if (compactRaw.includes(hint.token) || rawTokens.has(hint.token)) {
      for (const pid of hint.providerIds) {
        hintedProviders.add(pid);
      }
    }
  }

  type ScoredCandidate = RankedCatalogCandidate & {
    authority: number;
    dedupeStem: string;
    nameCompact: string;
    hasColonTag: boolean;
  };

  const seenCanonical = new Set<string>();
  const scored: ScoredCandidate[] = [];

  for (const [providerId, provider] of catalog.entries()) {
    if (
      providerId === LOCAL_PRICE_TABLE_PROVIDER_ID ||
      providerId === MANUAL_PRICE_TABLE_PROVIDER_ID
    ) {
      continue;
    }

    for (const model of provider.modelsByLower.values()) {
      if (!isNonZeroTokenCost(model.cost)) continue;
      const canonicalKey = `${providerId}/${normalizeModelLookupKey(model.id)}`;
      if (seenCanonical.has(canonicalKey)) {
        continue;
      }
      seenCanonical.add(canonicalKey);

      const authority = getProviderAuthorityTier(providerId, model.id);
      // Exclude third-party reseller listings hosted inside another lab's
      // official provider so official pricing isn't shadowed by reseller markup
      // or split across multiple duplicate options.
      if (authority === 1) {
        continue;
      }

      const modelNorm = normalizeModelLookupKey(model.id);
      const modelLeaf = modelNorm.includes("/")
        ? (modelNorm.split("/").at(-1) ?? modelNorm)
        : modelNorm;

      if (
        providerId === FALLBACK_CATALOG_PROVIDER_ID &&
        isNoisyFallbackCandidate(catalog, model.id, modelLeaf, leaf)
      ) {
        continue;
      }

      const dateStrippedLeaf = stripDateSnapshotSuffix(modelLeaf) ?? modelLeaf;
      const previewStrippedLeaf = dateStrippedLeaf.replace(
        /-(?:preview|instruct)$/,
        "",
      );
      const variantLeaves = new Set([modelLeaf, dateStrippedLeaf]);
      if (
        previewStrippedLeaf !== dateStrippedLeaf &&
        previewStrippedLeaf.includes("-")
      ) {
        variantLeaves.add(previewStrippedLeaf);
      }

      let bestLexical = 0;
      for (const variantLeaf of variantLeaves) {
        const compactModel = toCompactAlnum(variantLeaf);
        if (!compactModel) continue;

        let lexical = 0;

        // Exact compact substring containment (e.g. `xopglm52` contains `glm52`,
        // `xdeepseekv41flash` contains date-stripped `deepseekv41flash`).
        if (compactModel.length >= 4 && compactRaw.includes(compactModel)) {
          lexical += 0.55 + Math.min(0.35, compactModel.length / 25);
        } else if (
          compactRaw.length >= 4 &&
          compactModel.includes(compactRaw)
        ) {
          lexical += 0.45 + Math.min(0.25, compactRaw.length / 25);
        }

        // Token overlap.
        const modelTokens = tokenizeModelName(variantLeaf);
        let tokenHits = 0;
        for (const token of modelTokens) {
          if (rawTokens.has(token)) {
            tokenHits += 1;
          }
        }
        if (modelTokens.length > 0 && tokenHits > 0) {
          lexical +=
            0.35 * (tokenHits / Math.max(rawTokens.size, modelTokens.length));
        }

        // Character trigram Dice similarity on compact alphanumeric strings.
        const modelTrigrams = buildTrigrams(compactModel);
        lexical += 0.4 * diceSimilarity(rawTrigrams, modelTrigrams);

        if (lexical > bestLexical) {
          bestLexical = lexical;
        }
      }

      let score = bestLexical;

      // Brand/provider hint bonus (including `__fallback__` entries whose own
      // canonical model belongs to the hinted official lab, e.g. retired
      // `gemini-3-pro-preview` or `mimo-v2.5`).
      const effectiveProviderIds =
        providerId === FALLBACK_CATALOG_PROVIDER_ID
          ? resolveOfficialPricingProviderIds(extractCanonicalLeaf(model.id))
          : [providerId];
      if (effectiveProviderIds.some((pid) => hintedProviders.has(pid))) {
        score += 0.18;
      }

      // Authority tie-breaker preferring primary official > secondary official
      // > curated fallback.
      if (authority === 3) {
        score += 0.08;
      } else if (authority === 2) {
        score += 0.04;
      }

      if (score > MIN_CANDIDATE_SCORE) {
        scored.push({
          key: `${providerId}/${model.id}`,
          providerId,
          providerName: provider.name,
          modelId: model.id,
          modelName: model.name,
          cost: model.cost,
          score,
          authority,
          dedupeStem: buildCanonicalDedupeStem(model.id),
          nameCompact: toCompactAlnum(model.name),
          hasColonTag: modelLeaf.includes(":"),
        });
      }
    }
  }

  // Collapse logically identical models mirrored across regional providers
  // (e.g. `zai/glm-5.2` vs `zhipuai/glm-5.2`, `moonshotai/kimi-k3` vs
  // `moonshotai-cn/kimi-k3`) or `__fallback__` copies/colon-variants into one
  // authoritative candidate so softmax choice probability is not fragmented.
  const bestByStem = new Map<string, ScoredCandidate>();
  for (const item of scored) {
    const existing = bestByStem.get(item.dedupeStem);
    if (
      !existing ||
      item.authority > existing.authority ||
      (item.authority === existing.authority &&
        !item.hasColonTag &&
        existing.hasColonTag) ||
      (item.authority === existing.authority &&
        item.hasColonTag === existing.hasColonTag &&
        item.score > existing.score) ||
      (item.authority === existing.authority &&
        item.hasColonTag === existing.hasColonTag &&
        item.score === existing.score &&
        item.key.localeCompare(existing.key) < 0)
    ) {
      bestByStem.set(item.dedupeStem, item);
    }
  }

  // Within the same provider, collapse aliases pointing to the exact same
  // display model name (e.g. `deepseek/deepseek-flash` "DeepSeek V4.1 Flash
  // 1017" vs `deepseek/deepseek-v4.1-flash-1017`), keeping the more explicit
  // versioned id.
  const dedupedByProviderName = new Map<string, ScoredCandidate>();
  for (const item of bestByStem.values()) {
    const providerNameKey = `${item.providerId}::${item.nameCompact}`;
    const existing = dedupedByProviderName.get(providerNameKey);
    if (
      !existing ||
      item.modelId.length > existing.modelId.length ||
      (item.modelId.length === existing.modelId.length &&
        item.score > existing.score)
    ) {
      dedupedByProviderName.set(providerNameKey, item);
    }
  }

  // For `__fallback__` candidates, also collapse identical-model packaging
  // mirrors (`-reasoning` vs `-non-reasoning`, `-instruct` vs `-instant` /
  // `-turbo` / `-fp8`) so probability mass is not split across clones.
  const sorted = Array.from(dedupedByProviderName.values()).sort(
    (left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }
      return left.key.localeCompare(right.key);
    },
  );

  const seenFallbackPackaging = new Set<string>();
  const deduped: ScoredCandidate[] = [];
  for (const item of sorted) {
    if (item.providerId === FALLBACK_CATALOG_PROVIDER_ID) {
      const packagingStem = buildFallbackPackagingStem(item.modelId);
      if (packagingStem && seenFallbackPackaging.has(packagingStem)) {
        continue;
      }
      if (packagingStem) {
        seenFallbackPackaging.add(packagingStem);
      }
    }
    deduped.push(item);
    if (deduped.length >= limit) {
      break;
    }
  }

  return deduped.map(
    ({
      authority: _authority,
      dedupeStem: _dedupeStem,
      nameCompact: _nameCompact,
      hasColonTag: _hasColonTag,
      ...candidate
    }) => candidate,
  );
}

function resolveRequiredVotes(
  modelCount: number,
  configuredMinVotes?: number,
): number {
  const defaultVotes =
    modelCount <= 1 ? 1 : modelCount === 2 ? 2 : Math.ceil(modelCount / 2);
  const raw = configuredMinVotes ?? defaultVotes;
  return Math.min(Math.max(1, Math.trunc(raw)), Math.max(1, modelCount));
}

async function callSinglePricingModel(
  config: Pick<
    PricingAiConfig,
    "apiBaseUrl" | "apiKey" | "minConfidence" | "timeoutMs"
  >,
  model: string,
  rawModel: string,
  candidates: readonly RankedCatalogCandidate[],
  criteria: Record<string, string>,
  validChoices: ReadonlySet<string>,
): Promise<PricingAiSingleModelResult> {
  const startedAt = Date.now();
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(buildSystemOneUrl(config.apiBaseUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model,
        state: JSON.stringify(
          {
            raw_model: rawModel,
            candidate_models: candidates.map((c) => ({
              key: c.key,
              name: c.modelName,
              provider: c.providerName,
            })),
          },
          null,
          2,
        ),
        questions: {
          matched_model: {
            type: "choice",
            instructions: [
              "Match `raw_model` (an AI coding-tool, gateway, or proxy model identifier) to its canonical official model in `candidate_models` for token cost estimation.",
              "Match ONLY when `raw_model` clearly identifies the EXACT same model family, version, and tier, ignoring non-pricing wrappers:",
              "- proxy, gateway, vendor, or client prefixes before the model name,",
              "- reasoning/effort modifiers (`-minimal`, `-low`, `-medium`, `-high`, `-xhigh`, `-thinking`, or `-max` when appended AFTER an explicit tier like `-pro-max` / `-flash-max`),",
              "- channel, plan, expiry, deployment, format, quantization, context, or date snapshot tags (e.g. `-preview`, `-latest`, `-free`, `-fp8`, `-cc-format`, `-expires-on-MMDD`, `-codeplan`, bracket/parenthetical tags like `[1m]` or `(high)`),",
              "- punctuation, casing, whitespace, or word-order swaps (`claude-<ver>-<tier>` == `claude-<tier>-<ver>`).",
              "Choose NONE if ANY of the following holds:",
              "- different version or generation (including minor versions like 4.1 vs 4.0, 2.0 vs 2.6, 1.x vs 2.x, or an unversioned/older release vs a newer numbered one),",
              "- different tier, size, speed SKU, or modality (e.g. mini/lite/nano/spark/heavy/prime/premium/image/video/ocr vs a different tier or text LLM),",
              "- missing a required tier or version when multiple tiers/versions exist, or a cryptic 1-4 character shorthand code without the full model name,",
              "- a custom, stealth, roleplay, or third-party model not present in `candidate_models`.",
            ].join("\n"),
            criteria,
          },
          should_map: {
            type: "noul",
            instructions:
              "Does `raw_model` unambiguously refer to the exact same model family, version, and tier as one of `candidate_models` (ignoring proxy prefixes, effort tags, channel/expiry/plan/date/quantization wrappers, and punctuation/word-order)? Answer false if version, tier, size, or modality differs, if tier/version is missing or cryptic, or if the model is absent from `candidate_models`.",
            criteria: {
              true: "Exact same model family, version, and tier exists in candidate_models.",
              false:
                "Different version/tier/modality, missing tier/version, cryptic shorthand, or absent from candidate_models.",
            },
          },
        },
      }),
      signal: controller.signal,
    });

    const latencyMs = Date.now() - startedAt;
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      return {
        model,
        ok: false,
        latencyMs,
        choice: "NONE",
        probability: 0,
        shouldMapProb: 0,
        votedCandidateKey: null,
        error: `HTTP ${response.status}${errorText ? `: ${errorText.slice(0, 200)}` : ""}`,
      };
    }

    const body = (await response.json()) as unknown;
    const answers = extractAnswerMap(body);
    const { choice, probability } = parseChoiceAnswer(
      answers.get("matched_model"),
      validChoices,
    );
    const shouldMapProb = parseNoulProbability(answers.get("should_map"));
    const votedCandidateKey =
      choice !== "NONE" &&
      probability >= config.minConfidence &&
      shouldMapProb >= MIN_SHOULD_MAP_PROB
        ? choice
        : null;

    return {
      model,
      ok: true,
      latencyMs,
      choice,
      probability,
      shouldMapProb,
      votedCandidateKey,
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const message =
      error instanceof Error
        ? error.name === "AbortError"
          ? `Timeout after ${timeoutMs}ms`
          : error.message
        : String(error);
    return {
      model,
      ok: false,
      latencyMs,
      choice: "NONE",
      probability: 0,
      shouldMapProb: 0,
      votedCandidateKey: null,
      error: message,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Aggregate single- or multi-model decision votes with fault-tolerant quorum
 * semantics:
 * - Decisive match: a unique candidate reaches `requiredVotes` (even if another
 *   model failed).
 * - Inconclusive (`ok: false`): all models failed, OR failed models could still
 *   have pushed the leading candidate to `requiredVotes` — caller must NOT
 *   negative-cache this result so it retries cleanly later.
 * - Decisive unmatched (`ok: true, matched: null`): mathematically impossible
 *   for any candidate to reach `requiredVotes` even if failed models had voted
 *   for it.
 */
export function resolvePricingConsensus(
  candidates: readonly RankedCatalogCandidate[],
  modelResults: readonly PricingAiSingleModelResult[],
  requiredVotes: number,
): JevPricingEvaluationResult {
  const candidateByKey = new Map(candidates.map((c) => [c.key, c]));
  const votesByKey = new Map<string, PricingAiSingleModelResult[]>();
  let succeededModels = 0;
  let failedModels = 0;

  for (const result of modelResults) {
    if (!result.ok) {
      failedModels += 1;
      continue;
    }
    succeededModels += 1;
    if (
      result.votedCandidateKey &&
      candidateByKey.has(result.votedCandidateKey)
    ) {
      const list = votesByKey.get(result.votedCandidateKey) ?? [];
      list.push(result);
      votesByKey.set(result.votedCandidateKey, list);
    }
  }

  let bestKey: string | null = null;
  let bestVotes = 0;
  let secondBestVotes = 0;

  for (const [key, voters] of votesByKey.entries()) {
    const count = voters.length;
    if (count > bestVotes) {
      secondBestVotes = bestVotes;
      bestVotes = count;
      bestKey = key;
    } else if (count > secondBestVotes) {
      secondBestVotes = count;
    }
  }

  const hasTie = bestVotes > 0 && bestVotes === secondBestVotes;

  if (bestKey && bestVotes >= requiredVotes && !hasTie) {
    const agreeing = votesByKey.get(bestKey) ?? [];
    const avgProb =
      agreeing.reduce((sum, item) => sum + item.probability, 0) /
      Math.max(1, agreeing.length);
    const avgShouldMap =
      agreeing.reduce((sum, item) => sum + item.shouldMapProb, 0) /
      Math.max(1, agreeing.length);

    return {
      ok: true,
      matched: candidateByKey.get(bestKey) ?? null,
      confidence: clamp(avgProb, 0, 1),
      shouldMapProb: clamp(avgShouldMap, 0, 1),
      votes: bestVotes,
      requiredVotes,
      succeededModels,
      failedModels,
      modelResults: [...modelResults],
    };
  }

  // If failed models could still have changed the outcome (or all models
  // failed), return `ok: false` so the caller does not write a false negative.
  if (
    succeededModels === 0 ||
    (failedModels > 0 && bestVotes + failedModels >= requiredVotes)
  ) {
    const firstError =
      modelResults.find((item) => !item.ok && item.error)?.error ??
      "Insufficient model quorum due to upstream errors";
    return {
      ok: false,
      matched: null,
      confidence: 0,
      shouldMapProb: 0,
      votes: bestVotes,
      requiredVotes,
      succeededModels,
      failedModels,
      modelResults: [...modelResults],
      error: firstError,
    };
  }

  const succeeding = modelResults.filter((item) => item.ok);
  const avgNoneConfidence =
    succeeding.reduce(
      (sum, item) =>
        sum +
        (item.choice === "NONE" ? item.probability : 1 - item.probability),
      0,
    ) / Math.max(1, succeeding.length);
  const avgShouldMap =
    succeeding.reduce((sum, item) => sum + item.shouldMapProb, 0) /
    Math.max(1, succeeding.length);

  return {
    ok: true,
    matched: null,
    confidence: clamp(avgNoneConfidence, 0, 1),
    shouldMapProb: clamp(avgShouldMap, 0, 1),
    votes: bestVotes,
    requiredVotes,
    succeededModels,
    failedModels,
    modelResults: [...modelResults],
  };
}

export async function evaluateModelPricingWithJev(
  config: PricingAiConfig,
  rawModel: string,
  candidates: readonly RankedCatalogCandidate[],
): Promise<JevPricingEvaluationResult> {
  const models = Array.from(
    new Set(config.models.map((m) => m.trim()).filter(Boolean)),
  );
  const requiredVotes = resolveRequiredVotes(models.length, config.minVotes);

  if (candidates.length === 0) {
    return {
      ok: true,
      matched: null,
      confidence: 1,
      shouldMapProb: 0,
      votes: 0,
      requiredVotes,
      succeededModels: 0,
      failedModels: 0,
      modelResults: [],
    };
  }

  if (models.length === 0) {
    return {
      ok: false,
      matched: null,
      confidence: 0,
      shouldMapProb: 0,
      votes: 0,
      requiredVotes: 1,
      succeededModels: 0,
      failedModels: 0,
      modelResults: [],
      error: "No pricing decision models configured",
    };
  }

  const criteria: Record<string, string> = {};
  for (const candidate of candidates) {
    criteria[candidate.key] = `${candidate.key} (${candidate.modelName})`;
  }
  criteria.NONE =
    "None of the candidates is the same model (different version/generation, different tier/modality, bare family name, cryptic abbreviation, unrelated model, or custom/local/unknown name).";

  const validChoices = new Set<string>([
    ...candidates.map((c) => c.key),
    "NONE",
  ]);

  const modelResults = await Promise.all(
    models.map((model) =>
      callSinglePricingModel(
        config,
        model,
        rawModel,
        candidates,
        criteria,
        validChoices,
      ),
    ),
  );

  return resolvePricingConsensus(candidates, modelResults, requiredVotes);
}

export async function testPricingAiConnection(
  config: Pick<
    PricingAiConfig,
    "apiBaseUrl" | "apiKey" | "models" | "timeoutMs"
  >,
): Promise<PricingAiConnectionTestResult[]> {
  const models = Array.from(
    new Set(config.models.map((m) => m.trim()).filter(Boolean)),
  );
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = buildSystemOneUrl(config.apiBaseUrl);

  return Promise.all(
    models.map(async (model): Promise<PricingAiConnectionTestResult> => {
      const startedAt = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${config.apiKey}`,
          },
          body: JSON.stringify({
            model,
            state: JSON.stringify({ status: "ok", ping: true }),
            questions: PING_QUESTIONS,
          }),
          signal: controller.signal,
        });

        const latencyMs = Date.now() - startedAt;
        if (!response.ok) {
          const errorText = await response.text().catch(() => "");
          return {
            model,
            ok: false,
            status: response.status,
            latencyMs,
            error: `HTTP ${response.status}${errorText ? `: ${errorText.slice(0, 200)}` : ""}`,
          };
        }

        await response.json();
        return {
          model,
          ok: true,
          status: response.status,
          latencyMs,
        };
      } catch (error) {
        const latencyMs = Date.now() - startedAt;
        const message =
          error instanceof Error
            ? error.name === "AbortError"
              ? `Timeout after ${timeoutMs}ms`
              : error.message
            : String(error);
        return {
          model,
          ok: false,
          status: null,
          latencyMs,
          error: message,
        };
      } finally {
        clearTimeout(timer);
      }
    }),
  );
}

export async function resolveAndCacheModels(
  rawModels: readonly string[],
  options?: {
    forceUnmatched?: boolean;
    maxModels?: number;
  },
): Promise<ResolveAndCacheModelsSummary> {
  const summary: ResolveAndCacheModelsSummary = {
    scanned: 0,
    matchedByCatalog: 0,
    matchedByJev: 0,
    unmatched: 0,
    skippedCached: 0,
    skippedAiDisabled: 0,
    errors: 0,
  };

  const uniqueByKey = new Map<string, string>();
  for (const raw of rawModels) {
    const trimmed = raw.trim();
    const key = normalizeModelLookupKey(trimmed);
    if (!key || SKIPPED_PLACEHOLDER_MODELS.has(key)) {
      continue;
    }
    if (!uniqueByKey.has(key)) {
      uniqueByKey.set(key, trimmed);
    }
  }

  const maxModels = options?.maxModels ?? uniqueByKey.size;
  const targets = Array.from(uniqueByKey.entries()).slice(0, maxModels);
  summary.scanned = targets.length;
  if (targets.length === 0) {
    return summary;
  }

  const [baseCatalog, settings, existingRows] = await Promise.all([
    getBasePricingCatalog(),
    getRuntimeSettings(),
    prisma?.modelPricingCache?.findMany
      ? prisma.modelPricingCache.findMany({
          where: {
            rawModel: { in: targets.map(([key]) => key) },
          },
        })
      : Promise.resolve([]),
  ]);

  const nowMs = Date.now();
  const existingByKey = new Map(existingRows.map((row) => [row.rawModel, row]));
  const aiReady = Boolean(
    settings.pricingAi.enabled &&
      settings.pricingAi.apiBaseUrl &&
      settings.pricingAi.apiKey &&
      settings.pricingAi.models.length > 0,
  );

  let nextIndex = 0;
  const workerCount = Math.min(DEFAULT_CONCURRENCY, targets.length);

  async function processOne(key: string, rawModel: string) {
    const existing = existingByKey.get(key);
    const isFresh =
      existing &&
      (existing.expiresAt === null || existing.expiresAt.getTime() > nowMs);

    if (isFresh && existing.source === "manual") {
      summary.skippedCached += 1;
      return;
    }

    if (
      isFresh &&
      !(options?.forceUnmatched && existing.status === "unmatched")
    ) {
      summary.skippedCached += 1;
      return;
    }

    // Layer 1 + 2: Deterministic official + fallback catalog resolution.
    const directMatch = resolveOfficialPricingMatch(baseCatalog, rawModel);
    if (directMatch?.cost) {
      await upsertModelPricingCacheEntry({
        rawModel: key,
        status: "matched",
        source: "catalog",
        providerId: directMatch.providerId,
        providerName: directMatch.providerName,
        matchedModelId: directMatch.modelId,
        matchedModelName: directMatch.modelName,
        cost: directMatch.cost,
        confidence: 1,
        expiresAt: new Date(Date.now() + MATCHED_CACHE_TTL_MS),
      });
      summary.matchedByCatalog += 1;
      return;
    }

    if (!aiReady || !baseCatalog) {
      summary.skippedAiDisabled += 1;
      return;
    }

    // Deduplicate concurrent in-flight jev calls for the same model.
    const existingInflight = inflightModelResolutions.get(key);
    if (existingInflight) {
      await existingInflight;
      summary.skippedCached += 1;
      return;
    }

    const resolutionPromise = (async () => {
      const candidates = rankCatalogCandidatesForRawModel(
        baseCatalog,
        rawModel,
      );
      if (candidates.length === 0) {
        await upsertModelPricingCacheEntry({
          rawModel: key,
          status: "unmatched",
          source: "jev",
          confidence: 1,
          expiresAt: new Date(Date.now() + UNMATCHED_CACHE_TTL_MS),
        });
        summary.unmatched += 1;
        return;
      }

      const evaluation = await evaluateModelPricingWithJev(
        {
          apiBaseUrl: settings.pricingAi.apiBaseUrl,
          apiKey: settings.pricingAi.apiKey,
          models: settings.pricingAi.models,
          minConfidence: settings.pricingAi.minConfidence,
          minVotes: settings.pricingAi.minVotes,
        },
        rawModel,
        candidates,
      );

      if (!evaluation.ok) {
        summary.errors += 1;
        return;
      }

      if (evaluation.matched) {
        await upsertModelPricingCacheEntry({
          rawModel: key,
          status: "matched",
          source: "jev",
          providerId: evaluation.matched.providerId,
          providerName: evaluation.matched.providerName,
          matchedModelId: evaluation.matched.modelId,
          matchedModelName: evaluation.matched.modelName,
          cost: evaluation.matched.cost,
          confidence: evaluation.confidence,
          expiresAt: new Date(Date.now() + MATCHED_CACHE_TTL_MS),
        });
        summary.matchedByJev += 1;
      } else {
        await upsertModelPricingCacheEntry({
          rawModel: key,
          status: "unmatched",
          source: "jev",
          confidence: evaluation.confidence,
          expiresAt: new Date(Date.now() + UNMATCHED_CACHE_TTL_MS),
        });
        summary.unmatched += 1;
      }
    })();

    inflightModelResolutions.set(key, resolutionPromise);
    try {
      await resolutionPromise;
    } finally {
      if (inflightModelResolutions.get(key) === resolutionPromise) {
        inflightModelResolutions.delete(key);
      }
    }
  }

  async function worker() {
    while (nextIndex < targets.length) {
      const pair = targets[nextIndex];
      nextIndex += 1;
      if (!pair) break;
      await processOne(pair[0], pair[1]);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (
    summary.matchedByJev > 0 ||
    (options?.forceUnmatched && summary.matchedByCatalog > 0)
  ) {
    try {
      await invalidateLeaderboardSnapshots(prisma, { dates: [new Date()] });
    } catch {
      // Best-effort snapshot invalidation.
    }
  }

  return summary;
}

export async function resolveIngestModelsInBackground(
  payload: ReturnType<typeof ingestRequestSchema.parse>,
): Promise<void> {
  try {
    const models: string[] = [];
    for (const bucket of payload.buckets) {
      if (bucket.model) {
        models.push(bucket.model);
      }
    }
    for (const session of payload.sessions) {
      if (session.primaryModel) {
        models.push(session.primaryModel);
      }
      for (const usage of session.modelUsages ?? []) {
        if (usage.model) {
          models.push(usage.model);
        }
      }
    }

    if (models.length === 0) {
      return;
    }

    await resolveAndCacheModels(models, { maxModels: 25 });
  } catch (error) {
    console.error("Failed to resolve unpriced models in background", { error });
  }
}
