use crate::config::atomic_write_string;
use crate::paths::get_pricing_cache_path;
use chrono::{DateTime, Utc};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::{OnceLock, RwLock};
use std::time::Duration;

pub const PRIMARY_PRICING_CATALOG_URL: &str = "https://basellm.github.io/llm-metadata/api/all.json";
pub const PRIMARY_PRICING_MANIFEST_URL: &str =
  "https://basellm.github.io/llm-metadata/api/manifest.json";
pub const MODELS_DEV_CATALOG_URL: &str = "https://models.dev/api.json";
pub const OPENROUTER_MODELS_URL: &str = "https://openrouter.ai/api/v1/models";
pub const LITELLM_PRICES_URL: &str =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

pub const PRICING_CACHE_TTL_SECS: i64 = 6 * 60 * 60;
const FETCH_TIMEOUT_SECS: u64 = 15;
const MANIFEST_TIMEOUT_SECS: u64 = 5;
const MAX_CATALOG_RESPONSE_BYTES: usize = 20 * 1024 * 1024;
const FALLBACK_PROVIDER_ID: &str = "__fallback__";
const BUILTIN_PROVIDER_ID: &str = "__builtin__";

const FALLBACK_REFERENCE_PROVIDERS: &[&str] = &[
  "openrouter",
  "opencode-go",
  "tokenharbor",
  "siliconflow",
  "siliconflow-cn",
  "nano-gpt",
  "venice",
  "helicone",
];

const EFFORT_SUFFIXES: &[&str] = &["-minimal", "-low", "-medium", "-high", "-xhigh"];
const CLAUDE_EFFORT_SUFFIXES: &[&str] =
  &["-minimal", "-low", "-medium", "-high", "-xhigh", "-max"];
const GEMINI_MODIFIER_SUFFIXES: &[&str] =
  &["-tiered", "-minimal", "-low", "-medium", "-high", "-xhigh"];
const EFFORT_PREFIXES: &[&str] = &[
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
const RELAY_PREFIXES: &[&str] = &[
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
  "claude-",
  "qwen",
  "mistral-",
];

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PricingCost {
  #[serde(skip_serializing_if = "Option::is_none")]
  pub input: Option<f64>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub output: Option<f64>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub reasoning: Option<f64>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub cache_read: Option<f64>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub cache_write: Option<f64>,
}

impl PricingCost {
  pub fn is_non_zero(&self) -> bool {
    self.input.unwrap_or(0.0) > 0.0
      || self.output.unwrap_or(0.0) > 0.0
      || self.reasoning.unwrap_or(0.0) > 0.0
      || self.cache_read.unwrap_or(0.0) > 0.0
      || self.cache_write.unwrap_or(0.0) > 0.0
  }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModelEntry {
  pub id: String,
  pub name: String,
  pub cost: PricingCost,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedProviderCatalog {
  pub id: String,
  pub name: String,
  pub models: HashMap<String, CatalogModelEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedPricingSnapshot {
  pub version: u32,
  pub updated_at: String,
  pub sources: Vec<String>,
  pub providers: Vec<PersistedProviderCatalog>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedModelPrice {
  pub provider_id: String,
  pub provider_name: String,
  pub model_id: String,
  pub model_name: String,
  pub cost: PricingCost,
}

#[derive(Debug, Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CostBreakdown {
  pub total_usd: f64,
  pub input_usd: f64,
  pub output_usd: f64,
  pub reasoning_usd: f64,
  pub cache_read_usd: f64,
  pub cache_creation_usd: f64,
  pub cache_saved_usd: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingCatalogStatus {
  pub model_count: usize,
  pub updated_at: Option<String>,
  pub sources: Vec<String>,
  pub using_builtin_only: bool,
}

#[derive(Debug, Clone)]
pub struct PricingCatalog {
  providers: HashMap<String, PersistedProviderCatalog>,
  builtin: HashMap<String, CatalogModelEntry>,
  updated_at: Option<String>,
  sources: Vec<String>,
}

struct PricingStore {
  catalog: PricingCatalog,
  memo: HashMap<String, Option<ResolvedModelPrice>>,
}

static GLOBAL_PRICING: OnceLock<RwLock<PricingStore>> = OnceLock::new();
static REFRESH_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

fn global_store() -> &'static RwLock<PricingStore> {
  GLOBAL_PRICING.get_or_init(|| {
    let catalog = load_catalog_from_disk_or_builtin(&get_pricing_cache_path());
    RwLock::new(PricingStore {
      catalog,
      memo: HashMap::new(),
    })
  })
}

fn refresh_mutex() -> &'static tokio::sync::Mutex<()> {
  REFRESH_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

pub fn normalize_lookup_key(raw: &str) -> String {
  raw.trim().to_ascii_lowercase()
}

fn is_year_month_day(y: u32, m: u32, d: u32) -> bool {
  (2000..=2099).contains(&y) && (1..=12).contains(&m) && (1..=31).contains(&d)
}

fn is_month_day(m: u32, d: u32) -> bool {
  (1..=12).contains(&m) && (1..=31).contains(&d)
}

/// Strip a single trailing date-snapshot suffix (e.g. `-20250514`, `-2024-11-20`,
/// `-1017`, `-260915`, `-expires-on-2026-05-01`) without reducing a model id to
/// a bare single-segment prefix.
pub fn strip_date_snapshot_suffix(candidate: &str) -> Option<String> {
  let stripped = strip_date_suffix_inner(candidate)?;
  if stripped != candidate && stripped.contains('-') {
    Some(stripped.to_string())
  } else {
    None
  }
}

fn ascii_tail(s: &str, tail_len: usize) -> Option<(&str, &str)> {
  if s.len() <= tail_len {
    return None;
  }
  let split = s.len() - tail_len;
  let head = s.get(..split)?;
  let tail = s.get(split..)?;
  if tail.is_ascii() {
    Some((head, tail))
  } else {
    None
  }
}

fn strip_date_suffix_inner(s: &str) -> Option<&str> {
  if let Some(idx) = s.rfind("-expires-on-") {
    if let (Some(head), Some(tail)) = (s.get(..idx), s.get(idx + "-expires-on-".len()..)) {
      let clean = tail.replace('-', "");
      if (clean.len() == 8 || clean.len() == 4) && clean.chars().all(|c| c.is_ascii_digit()) {
        return Some(head);
      }
    }
  }

  // `-YYYY-MM-DD` (11 ASCII chars)
  if let Some((head, tail)) = ascii_tail(s, 11) {
    let bytes = tail.as_bytes();
    if bytes[0] == b'-' && bytes[5] == b'-' && bytes[8] == b'-' {
      if let (Some(ys), Some(ms), Some(ds)) = (tail.get(1..5), tail.get(6..8), tail.get(9..11)) {
        if let (Ok(y), Ok(m), Ok(d)) = (ys.parse::<u32>(), ms.parse::<u32>(), ds.parse::<u32>()) {
          if is_year_month_day(y, m, d) {
            return Some(head);
          }
        }
      }
    }
  }

  // `-YYYYMMDD` (9 ASCII chars)
  if let Some((head, tail)) = ascii_tail(s, 9) {
    if tail.starts_with("-20")
      && tail
        .get(1..)
        .is_some_and(|digits| digits.chars().all(|c| c.is_ascii_digit()))
    {
      if let (Some(ys), Some(ms), Some(ds)) = (tail.get(1..5), tail.get(5..7), tail.get(7..9)) {
        if let (Ok(y), Ok(m), Ok(d)) = (ys.parse::<u32>(), ms.parse::<u32>(), ds.parse::<u32>()) {
          if is_year_month_day(y, m, d) {
            return Some(head);
          }
        }
      }
    }
  }

  // `-MM-YYYY` (8 ASCII chars)
  if let Some((head, tail)) = ascii_tail(s, 8) {
    let bytes = tail.as_bytes();
    if bytes[0] == b'-' && bytes[3] == b'-' {
      if let (Some(ms), Some(ys)) = (tail.get(1..3), tail.get(4..8)) {
        if let (Ok(m), Ok(y)) = (ms.parse::<u32>(), ys.parse::<u32>()) {
          if (2000..=2099).contains(&y) && (1..=12).contains(&m) {
            return Some(head);
          }
        }
      }
    }
  }

  // `-YYYYMM` or `-YYMMDD` (7 ASCII chars)
  if let Some((head, tail)) = ascii_tail(s, 7) {
    if tail.starts_with('-')
      && tail
        .get(1..)
        .is_some_and(|digits| digits.chars().all(|c| c.is_ascii_digit()))
    {
      if tail.starts_with("-20") {
        if let (Some(ys), Some(ms)) = (tail.get(1..5), tail.get(5..7)) {
          if let (Ok(y), Ok(m)) = (ys.parse::<u32>(), ms.parse::<u32>()) {
            if (2000..=2099).contains(&y) && (1..=12).contains(&m) {
              return Some(head);
            }
          }
        }
      }
      if tail.starts_with("-2") {
        if let (Some(yys), Some(ms), Some(ds)) = (tail.get(1..3), tail.get(3..5), tail.get(5..7))
        {
          if let (Ok(yy), Ok(m), Ok(d)) =
            (yys.parse::<u32>(), ms.parse::<u32>(), ds.parse::<u32>())
          {
            if is_year_month_day(2000 + yy, m, d) {
              return Some(head);
            }
          }
        }
      }
    }
  }

  // `-MMDD` or `-YYMM` (5 ASCII chars)
  if let Some((head, tail)) = ascii_tail(s, 5) {
    if tail.starts_with('-')
      && tail
        .get(1..)
        .is_some_and(|digits| digits.chars().all(|c| c.is_ascii_digit()))
    {
      if let (Some(as_), Some(bs)) = (tail.get(1..3), tail.get(3..5)) {
        if let (Ok(a), Ok(b)) = (as_.parse::<u32>(), bs.parse::<u32>()) {
          if is_month_day(a, b) || ((23..=29).contains(&a) && (1..=12).contains(&b)) {
            return Some(head);
          }
        }
      }
    }
  }

  None
}

fn strip_bracket_tags(s: &str) -> String {
  let mut out = String::with_capacity(s.len());
  let mut depth = 0usize;
  for ch in s.chars() {
    if ch == '[' {
      depth += 1;
    } else if ch == ']' && depth > 0 {
      depth -= 1;
    } else if depth == 0 {
      out.push(ch);
    }
  }
  out.trim().to_string()
}

fn strip_paren_modifier_tags(s: &str) -> String {
  const TAGS: &[&str] = &[
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "auto",
    "thinking",
    "reasoning",
  ];
  let mut result = s.to_string();
  let mut search_from = 0usize;
  loop {
    let Some(search_slice) = result.get(search_from..) else {
      break;
    };
    let Some(rel_open) = search_slice.find('(') else {
      break;
    };
    let open = search_from + rel_open;
    let Some(after_open) = result.get(open + 1..) else {
      break;
    };
    let Some(rel_close) = after_open.find(')') else {
      break;
    };
    let close = open + 1 + rel_close;
    let Some(inner) = result.get(open + 1..close).map(str::trim) else {
      break;
    };
    let is_mod = TAGS.iter().any(|t| inner.eq_ignore_ascii_case(t))
      || (!inner.is_empty() && inner.chars().all(|c| c.is_ascii_digit()));
    if is_mod {
      result.replace_range(open..=close, "");
      search_from = open;
    } else {
      search_from = close + 1;
    }
  }
  result.trim().to_string()
}

fn replace_digit_dots_with_dashes(s: &str) -> String {
  let bytes = s.as_bytes();
  let mut out = String::with_capacity(s.len());
  for (i, ch) in s.char_indices() {
    if ch == '.'
      && i > 0
      && i + 1 < bytes.len()
      && bytes[i - 1].is_ascii_digit()
      && bytes[i + 1].is_ascii_digit()
    {
      out.push('-');
    } else {
      out.push(ch);
    }
  }
  out
}

fn swap_claude_version_tier(dashed: &str) -> Option<String> {
  // `claude-4-5-sonnet-20250929` -> `claude-sonnet-4-5-20250929`
  let rest = dashed.strip_prefix("claude-")?;
  for tier in ["opus", "sonnet", "haiku", "fable"] {
    let needle = format!("-{tier}");
    if let Some(pos) = rest.find(&needle) {
      let (Some(ver), Some(after)) = (rest.get(..pos), rest.get(pos + needle.len()..)) else {
        continue;
      };
      if !ver.is_empty()
        && ver
          .chars()
          .all(|c| c.is_ascii_digit() || c == '-')
        && ver.chars().next().is_some_and(|c| c.is_ascii_digit())
        && (after.is_empty() || after.starts_with('-'))
      {
        return Some(format!("claude-{tier}-{ver}{after}"));
      }
    }
  }
  None
}

fn strip_any_suffix<'a>(s: &'a str, suffixes: &[&str]) -> &'a str {
  for suffix in suffixes {
    if let Some(stripped) = s.strip_suffix(suffix) {
      return stripped;
    }
  }
  s
}

fn build_claude_aliases(candidate: &str) -> Vec<String> {
  if !candidate.starts_with("claude-") {
    return Vec::new();
  }
  let dashed = replace_digit_dots_with_dashes(candidate);
  let mut stems = vec![dashed.clone()];
  if let Some(swapped) = swap_claude_version_tier(&dashed) {
    if swapped != dashed {
      stems.push(swapped);
    }
  }

  let mut aliases = Vec::new();
  for stem in stems {
    let without_effort = strip_any_suffix(&stem, CLAUDE_EFFORT_SUFFIXES);
    let without_thinking = without_effort
      .strip_suffix("-thinking")
      .unwrap_or(without_effort);
    let base = strip_any_suffix(without_thinking, CLAUDE_EFFORT_SUFFIXES);
    for item in [stem.as_str(), without_effort, without_thinking, base] {
      if item.len() > "claude-".len() {
        aliases.push(item.to_string());
      }
    }
  }
  aliases
}

fn build_deepseek_aliases(candidate: &str) -> Vec<String> {
  // `deepseek-v4-1-flash` -> `deepseek-v4.1-flash`
  let Some(rest) = candidate.strip_prefix("deepseek-v") else {
    return Vec::new();
  };
  let Some(dash_pos) = rest.find('-') else {
    return Vec::new();
  };
  let (Some(major), Some(after_major)) = (rest.get(..dash_pos), rest.get(dash_pos + 1..)) else {
    return Vec::new();
  };
  if major.is_empty() || !major.chars().all(|c| c.is_ascii_digit()) {
    return Vec::new();
  }
  let minor_end = after_major.find('-').unwrap_or(after_major.len());
  let (Some(minor), Some(tail)) = (after_major.get(..minor_end), after_major.get(minor_end..))
  else {
    return Vec::new();
  };
  if minor.is_empty() || !minor.chars().all(|c| c.is_ascii_digit()) {
    return Vec::new();
  }
  vec![format!("deepseek-v{major}.{minor}{tail}")]
}

fn build_effort_aliases(candidate: &str) -> Vec<String> {
  if candidate.starts_with("gemini-") {
    let mut aliases = Vec::new();
    let mut current = candidate;
    for _ in 0..3 {
      let next = strip_any_suffix(current, GEMINI_MODIFIER_SUFFIXES);
      if next == current || next.len() <= "gemini-".len() {
        break;
      }
      aliases.push(next.to_string());
      current = next;
    }
    return aliases;
  }

  if candidate.starts_with("deepseek-") {
    if let Some(base) = candidate.strip_suffix("-max") {
      if let Some(rest) = base.strip_prefix("deepseek-") {
        if !rest.is_empty() && rest.contains('-') {
          return vec![base.to_string()];
        }
      }
    }
  }

  let Some(prefix) = EFFORT_PREFIXES.iter().find(|p| candidate.starts_with(*p)) else {
    return Vec::new();
  };
  let base = strip_any_suffix(candidate, EFFORT_SUFFIXES);
  if base == candidate {
    return Vec::new();
  }
  let allows_bare =
    matches!(*prefix, "o1-" | "o3-" | "o4-") && base == prefix.trim_end_matches('-');
  if base.len() <= prefix.len() && !allows_bare {
    return Vec::new();
  }
  vec![base.to_string()]
}

fn build_relay_aliases(candidate: &str) -> Vec<String> {
  let Some(prefix) = RELAY_PREFIXES.iter().find(|p| candidate.starts_with(*p)) else {
    return Vec::new();
  };
  let mut aliases = Vec::new();
  let mut current = candidate;
  for _ in 0..2 {
    let next = strip_any_suffix(current, &["-free", "-uncensored"]);
    if next == current || next.len() <= prefix.len() {
      break;
    }
    aliases.push(next.to_string());
    current = next;
  }
  aliases
}

fn push_unique(vec: &mut Vec<String>, seen: &mut HashSet<String>, item: String) {
  if !item.is_empty() && seen.insert(item.clone()) {
    vec.push(item);
  }
}

/// Mirrors `web/lib/pricing/resolve.ts` (`buildModelLookupCandidates`).
pub fn build_model_lookup_candidates(raw_model: &str) -> Vec<String> {
  let normalized = normalize_lookup_key(raw_model);
  if normalized.is_empty() {
    return Vec::new();
  }

  let mut out = Vec::new();
  let mut seen = HashSet::new();
  push_unique(&mut out, &mut seen, normalized.clone());

  let last_segment = normalized
    .rsplit_once('/')
    .map(|(_, tail)| tail.to_string())
    .unwrap_or_default();
  if !last_segment.is_empty() {
    push_unique(&mut out, &mut seen, last_segment.clone());
  }

  let colon_inputs: Vec<String> = [normalized.as_str(), last_segment.as_str()]
    .into_iter()
    .filter(|v| !v.is_empty() && v.contains(':'))
    .map(str::to_string)
    .collect();

  for val in &colon_inputs {
    if let Some((before, _)) = val.split_once(':') {
      push_unique(&mut out, &mut seen, before.to_string());
    }
  }
  for val in &colon_inputs {
    if let Some((_, after)) = val.split_once(':') {
      if after.is_empty() {
        continue;
      }
      push_unique(&mut out, &mut seen, after.to_string());
      let after_last = after
        .rsplit_once('/')
        .map(|(_, t)| t.to_string())
        .unwrap_or_default();
      if !after_last.is_empty() {
        push_unique(&mut out, &mut seen, after_last.clone());
      }
      for nested in [after, after_last.as_str()] {
        if let Some((nested_before, _)) = nested.split_once(':') {
          push_unique(&mut out, &mut seen, nested_before.to_string());
        }
      }
    }
  }

  let snapshot1 = out.clone();
  for candidate in snapshot1 {
    if candidate.contains('[') && candidate.contains(']') {
      let stripped = strip_bracket_tags(&candidate);
      push_unique(&mut out, &mut seen, stripped);
    }
    if candidate.contains('(') && candidate.contains(')') {
      let stripped = strip_paren_modifier_tags(&candidate);
      if stripped != candidate {
        push_unique(&mut out, &mut seen, stripped);
      }
    }
  }

  let snapshot2 = out.clone();
  for candidate in snapshot2 {
    if candidate.chars().any(char::is_whitespace) {
      let hyphenated = candidate.split_whitespace().collect::<Vec<_>>().join("-");
      push_unique(&mut out, &mut seen, hyphenated);
    }
  }

  let expand_family = |cand: &str, out: &mut Vec<String>, seen: &mut HashSet<String>| {
    for a in build_claude_aliases(cand) {
      push_unique(out, seen, a);
    }
    for a in build_deepseek_aliases(cand) {
      push_unique(out, seen, a);
    }
    for a in build_effort_aliases(cand) {
      push_unique(out, seen, a);
    }
    for a in build_relay_aliases(cand) {
      push_unique(out, seen, a);
    }
  };

  let snapshot3 = out.clone();
  for candidate in snapshot3 {
    expand_family(&candidate, &mut out, &mut seen);
  }
  let snapshot4 = out.clone();
  for candidate in snapshot4 {
    expand_family(&candidate, &mut out, &mut seen);
  }
  let snapshot5 = out.clone();
  for candidate in snapshot5 {
    if let Some(stripped) = strip_date_snapshot_suffix(&candidate) {
      push_unique(&mut out, &mut seen, stripped.clone());
      expand_family(&stripped, &mut out, &mut seen);
    }
  }

  out
}

fn match_official_provider_ids(candidate: &str) -> Option<&'static [&'static str]> {
  if candidate.starts_with("claude-") {
    Some(&["anthropic"])
  } else if candidate.starts_with("gpt-")
    || candidate == "o1"
    || candidate.starts_with("o1-")
    || candidate == "o3"
    || candidate.starts_with("o3-")
    || candidate == "o4"
    || candidate.starts_with("o4-")
    || candidate.starts_with("codex-")
    || candidate.starts_with("text-embedding-")
    || candidate.starts_with("text-moderation-")
    || candidate.starts_with("omni-moderation-")
  {
    Some(&["openai"])
  } else if candidate.starts_with("gemini-") {
    Some(&["google"])
  } else if candidate.starts_with("deepseek-") {
    Some(&["deepseek"])
  } else if candidate.starts_with("kimi-") {
    Some(&["moonshotai", "moonshotai-cn"])
  } else if candidate.starts_with("glm-") {
    Some(&["zai", "zhipuai"])
  } else if candidate.starts_with("qwen")
    || candidate.starts_with("qwq-")
    || candidate.starts_with("qvq-")
  {
    Some(&["alibaba", "alibaba-cn"])
  } else if candidate.starts_with("minimax-") {
    Some(&["minimax", "minimax-cn"])
  } else if candidate.starts_with("step-") || candidate.starts_with("stepaudio-") {
    Some(&["stepfun-ai", "stepfun"])
  } else if candidate.starts_with("grok-") {
    Some(&["xai"])
  } else if candidate.starts_with("mistral-")
    || candidate.starts_with("ministral-")
    || candidate.starts_with("magistral-")
    || candidate.starts_with("codestral")
    || candidate.starts_with("pixtral-")
    || candidate.starts_with("devstral")
  {
    Some(&["mistral"])
  } else if candidate.starts_with("command-") || candidate.starts_with("embed-") {
    Some(&["cohere"])
  } else if candidate.starts_with("mimo-") {
    Some(&["xiaomi"])
  } else if candidate.starts_with("muse-") {
    Some(&["meta"])
  } else if candidate.starts_with("doubao-") {
    Some(&["volcengine"])
  } else if candidate == "sonar" || candidate.starts_with("sonar-") {
    Some(&["perplexity"])
  } else {
    None
  }
}

fn all_official_provider_ids() -> HashSet<&'static str> {
  [
    "anthropic",
    "openai",
    "google",
    "deepseek",
    "moonshotai",
    "moonshotai-cn",
    "zai",
    "zhipuai",
    "alibaba",
    "alibaba-cn",
    "minimax",
    "minimax-cn",
    "stepfun-ai",
    "stepfun",
    "xai",
    "mistral",
    "cohere",
    "xiaomi",
    "meta",
    "volcengine",
    "perplexity",
  ]
  .into_iter()
  .collect()
}

pub fn resolve_official_provider_ids(candidates: &[String]) -> &'static [&'static str] {
  for cand in candidates {
    if let Some(ids) = match_official_provider_ids(cand) {
      return ids;
    }
  }
  &[]
}

impl PricingCatalog {
  pub fn resolve_model(&self, raw_model: &str) -> Option<ResolvedModelPrice> {
    let candidates = build_model_lookup_candidates(raw_model);
    if candidates.is_empty() {
      return None;
    }

    // 1. Official provider catalogs (from basellm/llm-metadata + models.dev).
    for provider_id in resolve_official_provider_ids(&candidates) {
      if let Some(provider) = self.providers.get(*provider_id) {
        for cand in &candidates {
          if let Some(entry) = provider.models.get(cand) {
            return Some(ResolvedModelPrice {
              provider_id: provider.id.clone(),
              provider_name: provider.name.clone(),
              model_id: entry.id.clone(),
              model_name: entry.name.clone(),
              cost: entry.cost,
            });
          }
        }
      }
    }

    // 2. Reference / fallback catalog (OpenRouter, LiteLLM, Helicone, SiliconFlow, etc.).
    if let Some(fallback) = self.providers.get(FALLBACK_PROVIDER_ID) {
      for cand in &candidates {
        if let Some(entry) = fallback.models.get(cand) {
          return Some(ResolvedModelPrice {
            provider_id: FALLBACK_PROVIDER_ID.to_string(),
            provider_name: fallback.name.clone(),
            model_id: entry.id.clone(),
            model_name: entry.name.clone(),
            cost: entry.cost,
          });
        }
      }
    }

    // 3. Built-in offline baseline price catalog.
    for cand in &candidates {
      if let Some(entry) = self.builtin.get(cand) {
        return Some(ResolvedModelPrice {
          provider_id: BUILTIN_PROVIDER_ID.to_string(),
          provider_name: "Built-in Baseline".to_string(),
          model_id: entry.id.clone(),
          model_name: entry.name.clone(),
          cost: entry.cost,
        });
      }
    }

    None
  }

  pub fn status(&self) -> PricingCatalogStatus {
    let mut keys = HashSet::<String>::new();
    for provider in self.providers.values() {
      for k in provider.models.keys() {
        keys.insert(k.clone());
      }
    }
    let using_builtin_only = keys.is_empty();
    for k in self.builtin.keys() {
      keys.insert(k.clone());
    }
    PricingCatalogStatus {
      model_count: keys.len(),
      updated_at: self.updated_at.clone(),
      sources: if self.sources.is_empty() {
        vec!["builtin".to_string()]
      } else {
        self.sources.clone()
      },
      using_builtin_only,
    }
  }
}

pub fn estimate_cost_from_rates(
  input_tokens: u64,
  output_tokens: u64,
  cached_tokens: u64,
  cache_creation_tokens: u64,
  reasoning_tokens: u64,
  cost: &PricingCost,
) -> CostBreakdown {
  let in_rate = cost.input.unwrap_or(0.0);
  let out_rate = cost.output.unwrap_or(0.0);
  let reas_rate = cost.reasoning.or(cost.output).unwrap_or(0.0);
  let cr_rate = cost.cache_read.unwrap_or(0.0);
  let cw_rate = cost.cache_write.or(cost.input).unwrap_or(0.0);

  let input_usd = (input_tokens as f64 / 1_000_000.0) * in_rate;
  let output_usd = (output_tokens as f64 / 1_000_000.0) * out_rate;
  let reasoning_usd = (reasoning_tokens as f64 / 1_000_000.0) * reas_rate;
  let cache_read_usd = (cached_tokens as f64 / 1_000_000.0) * cr_rate;
  let cache_creation_usd = (cache_creation_tokens as f64 / 1_000_000.0) * cw_rate;

  let read_discount = if cached_tokens > 0 && in_rate > cr_rate {
    (cached_tokens as f64 / 1_000_000.0) * (in_rate - cr_rate)
  } else {
    0.0
  };
  let write_premium = if cache_creation_tokens > 0 && cw_rate > in_rate {
    (cache_creation_tokens as f64 / 1_000_000.0) * (cw_rate - in_rate)
  } else {
    0.0
  };
  let cache_saved_usd = (read_discount - write_premium).max(0.0);

  CostBreakdown {
    total_usd: input_usd + output_usd + reasoning_usd + cache_read_usd + cache_creation_usd,
    input_usd,
    output_usd,
    reasoning_usd,
    cache_read_usd,
    cache_creation_usd,
    cache_saved_usd,
  }
}

/// Thread-safe, memoized lookup against the active Desktop pricing store.
pub fn resolve_model_price(raw_model: &str) -> Option<ResolvedModelPrice> {
  let key = normalize_lookup_key(raw_model);
  if key.is_empty() || key == "unknown" {
    return None;
  }

  let store = global_store();
  if let Ok(guard) = store.read() {
    if let Some(cached) = guard.memo.get(&key) {
      return cached.clone();
    }
  }

  let mut guard = store.write().unwrap_or_else(|e| e.into_inner());
  if let Some(cached) = guard.memo.get(&key) {
    return cached.clone();
  }
  let resolved = guard.catalog.resolve_model(&key);
  if guard.memo.len() >= 4096 {
    guard.memo.clear();
  }
  guard.memo.insert(key, resolved.clone());
  resolved
}

pub fn estimate_model_cost(
  raw_model: &str,
  input_tokens: u64,
  output_tokens: u64,
  cached_tokens: u64,
  cache_creation_tokens: u64,
  reasoning_tokens: u64,
) -> Option<(ResolvedModelPrice, CostBreakdown)> {
  let resolved = resolve_model_price(raw_model)?;
  let breakdown = estimate_cost_from_rates(
    input_tokens,
    output_tokens,
    cached_tokens,
    cache_creation_tokens,
    reasoning_tokens,
    &resolved.cost,
  );
  Some((resolved, breakdown))
}

pub fn get_pricing_status() -> PricingCatalogStatus {
  let guard = global_store().read().unwrap_or_else(|e| e.into_inner());
  guard.catalog.status()
}

pub fn should_refresh_pricing(now: DateTime<Utc>) -> bool {
  let guard = global_store().read().unwrap_or_else(|e| e.into_inner());
  let Some(raw) = guard.catalog.updated_at.as_deref() else {
    return true;
  };
  let Ok(parsed) = DateTime::parse_from_rfc3339(raw) else {
    return true;
  };
  let age = now.signed_duration_since(parsed.with_timezone(&Utc));
  age.num_seconds() >= PRICING_CACHE_TTL_SECS
}

fn builtin_pricing_map() -> HashMap<String, CatalogModelEntry> {
  // Rates in USD per 1M tokens: (id, input, output, cache_read, cache_write, reasoning)
  let rows: &[(&str, f64, f64, Option<f64>, Option<f64>, Option<f64>)] = &[
    // Anthropic Claude
    ("claude-opus-4-6", 5.0, 25.0, Some(0.5), Some(6.25), None),
    ("claude-opus-4-5", 5.0, 25.0, Some(0.5), Some(6.25), None),
    ("claude-opus-4-1", 15.0, 75.0, Some(1.5), Some(18.75), None),
    ("claude-opus-4", 15.0, 75.0, Some(1.5), Some(18.75), None),
    ("claude-sonnet-4-6", 3.0, 15.0, Some(0.3), Some(3.75), None),
    ("claude-sonnet-4-5", 3.0, 15.0, Some(0.3), Some(3.75), None),
    ("claude-sonnet-4", 3.0, 15.0, Some(0.3), Some(3.75), None),
    ("claude-3-7-sonnet", 3.0, 15.0, Some(0.3), Some(3.75), None),
    ("claude-3-5-sonnet", 3.0, 15.0, Some(0.3), Some(3.75), None),
    ("claude-haiku-4-5", 1.0, 5.0, Some(0.1), Some(1.25), None),
    ("claude-3-5-haiku", 0.8, 4.0, Some(0.08), Some(1.0), None),
    // OpenAI GPT / o-series / Codex
    ("gpt-5.4", 2.5, 15.0, Some(0.25), None, None),
    ("gpt-5.4-pro", 15.0, 120.0, None, None, None),
    ("gpt-5.4-mini", 0.75, 4.5, Some(0.075), None, None),
    ("gpt-5.3", 2.0, 12.0, Some(0.2), None, None),
    ("gpt-5.3-codex", 1.75, 14.0, Some(0.175), None, None),
    ("gpt-5.2", 1.75, 14.0, Some(0.175), None, None),
    ("gpt-5.2-codex", 1.75, 14.0, Some(0.175), None, None),
    ("gpt-5.1", 1.25, 10.0, Some(0.125), None, None),
    ("gpt-5.1-codex", 1.25, 10.0, Some(0.125), None, None),
    ("gpt-5.1-codex-max", 1.25, 10.0, Some(0.125), None, None),
    ("gpt-5.1-codex-mini", 0.25, 2.0, Some(0.025), None, None),
    ("gpt-5", 1.25, 10.0, Some(0.125), None, None),
    ("gpt-5-codex", 1.25, 10.0, Some(0.125), None, None),
    ("gpt-5-mini", 0.25, 2.0, Some(0.025), None, None),
    ("gpt-5-nano", 0.05, 0.4, Some(0.005), None, None),
    ("codex-mini-latest", 1.5, 6.0, Some(0.375), None, None),
    ("gpt-4.1", 2.0, 8.0, Some(0.5), None, None),
    ("gpt-4.1-mini", 0.4, 1.6, Some(0.1), None, None),
    ("gpt-4.1-nano", 0.1, 0.4, Some(0.025), None, None),
    ("gpt-4o", 2.5, 10.0, Some(1.25), None, None),
    ("gpt-4o-mini", 0.15, 0.6, Some(0.075), None, None),
    ("o1", 15.0, 60.0, Some(7.5), None, None),
    ("o1-mini", 1.1, 4.4, Some(0.55), None, None),
    ("o1-pro", 150.0, 600.0, None, None, None),
    ("o3", 2.0, 8.0, Some(0.5), None, None),
    ("o3-pro", 20.0, 80.0, None, None, None),
    ("o3-mini", 1.1, 4.4, Some(0.55), None, None),
    ("o4-mini", 1.1, 4.4, Some(0.275), None, None),
    // Google Gemini
    ("gemini-3.1-pro", 2.0, 12.0, Some(0.2), None, None),
    ("gemini-3.1-pro-preview", 2.0, 12.0, Some(0.2), None, None),
    ("gemini-3-pro", 2.0, 12.0, Some(0.2), None, None),
    ("gemini-3-pro-preview", 2.0, 12.0, Some(0.2), None, None),
    ("gemini-3-flash", 0.5, 3.0, Some(0.05), None, None),
    ("gemini-3-flash-preview", 0.5, 3.0, Some(0.05), None, None),
    ("gemini-2.5-pro", 1.25, 10.0, Some(0.125), None, None),
    ("gemini-2.5-pro-preview", 1.25, 10.0, Some(0.125), None, None),
    ("gemini-2.5-flash", 0.3, 2.5, Some(0.03), None, None),
    ("gemini-2.5-flash-preview", 0.3, 2.5, Some(0.03), None, None),
    ("gemini-2.5-flash-lite", 0.1, 0.4, Some(0.01), None, None),
    ("gemini-2.0-flash", 0.1, 0.4, Some(0.025), None, None),
    // DeepSeek
    ("deepseek-chat", 0.28, 0.42, Some(0.028), None, None),
    ("deepseek-reasoner", 0.28, 0.42, Some(0.028), None, Some(0.42)),
    ("deepseek-v3", 0.27, 1.1, Some(0.07), None, None),
    ("deepseek-v3.1", 0.28, 0.42, Some(0.028), None, None),
    ("deepseek-v3.2", 0.28, 0.42, Some(0.028), None, None),
    ("deepseek-r1", 0.55, 2.19, Some(0.14), None, Some(2.19)),
    // Z.ai / GLM
    ("glm-5", 1.0, 3.2, Some(0.2), None, None),
    ("glm-4.7", 0.6, 2.2, Some(0.11), None, None),
    ("glm-4.6", 0.6, 2.2, Some(0.11), None, None),
    ("glm-4.5", 0.6, 2.2, Some(0.11), None, None),
    ("glm-4.5-air", 0.2, 1.1, Some(0.03), None, None),
    // Moonshot Kimi
    ("kimi-k2.5", 0.6, 3.0, Some(0.1), None, None),
    ("kimi-k2", 0.6, 2.5, Some(0.15), None, None),
    ("kimi-k2-thinking", 0.6, 2.5, Some(0.15), None, None),
    ("kimi-for-coding", 0.6, 2.5, Some(0.15), None, None),
    // Alibaba Qwen
    ("qwen3-coder-plus", 1.0, 5.0, Some(0.1), None, None),
    ("qwen3-coder", 0.4, 1.6, Some(0.08), None, None),
    ("qwen3-max", 1.2, 6.0, Some(0.24), None, None),
    ("qwen3-235b-a22b", 0.22, 0.88, Some(0.05), None, None),
    ("qwen-max", 1.6, 6.4, Some(0.32), None, None),
    ("qwen-plus", 0.4, 1.2, Some(0.08), None, None),
    ("qwq-32b", 0.15, 0.45, None, None, None),
    // MiniMax
    ("minimax-m2.5", 0.3, 1.2, Some(0.03), Some(0.375), None),
    ("minimax-m2.1", 0.3, 1.2, Some(0.03), Some(0.375), None),
    ("minimax-m2", 0.3, 1.2, Some(0.03), Some(0.375), None),
    ("minimax-m1", 0.4, 2.2, None, None, None),
    // xAI Grok
    ("grok-4", 3.0, 15.0, Some(0.75), None, None),
    ("grok-4-fast", 0.2, 0.5, Some(0.05), None, None),
    ("grok-code-fast-1", 0.2, 1.5, Some(0.02), None, None),
    ("grok-3", 3.0, 15.0, Some(0.75), None, None),
    ("grok-3-mini", 0.3, 0.5, Some(0.075), None, None),
    // Mistral
    ("codestral-latest", 0.3, 0.9, None, None, None),
    ("codestral", 0.3, 0.9, None, None, None),
    ("devstral-medium-latest", 0.4, 2.0, None, None, None),
    ("devstral-small-latest", 0.1, 0.3, None, None, None),
    ("mistral-large-latest", 2.0, 6.0, None, None, None),
  ];

  let mut map = HashMap::with_capacity(rows.len());
  for (id, inp, out, cr, cw, reas) in rows {
    map.insert(
      (*id).to_string(),
      CatalogModelEntry {
        id: (*id).to_string(),
        name: (*id).to_string(),
        cost: PricingCost {
          input: Some(*inp),
          output: Some(*out),
          reasoning: *reas,
          cache_read: *cr,
          cache_write: *cw,
        },
      },
    );
  }
  map
}

fn load_catalog_from_disk_or_builtin(cache_path: &Path) -> PricingCatalog {
  let builtin = builtin_pricing_map();
  if let Ok(raw) = fs::read_to_string(cache_path) {
    if let Ok(snapshot) = serde_json::from_str::<PersistedPricingSnapshot>(&raw) {
      let mut providers = HashMap::new();
      for p in snapshot.providers {
        if !p.models.is_empty() {
          providers.insert(p.id.clone(), p);
        }
      }
      if !providers.is_empty() {
        return PricingCatalog {
          providers,
          builtin,
          updated_at: Some(snapshot.updated_at),
          sources: snapshot.sources,
        };
      }
    }
  }

  PricingCatalog {
    providers: HashMap::new(),
    builtin,
    updated_at: None,
    sources: vec!["builtin".to_string()],
  }
}

fn parse_number_value(val: Option<&Value>) -> Option<f64> {
  match val? {
    Value::Number(n) => n.as_f64().filter(|v| v.is_finite()),
    Value::String(s) => s.trim().parse::<f64>().ok().filter(|v| v.is_finite()),
    _ => None,
  }
}

fn normalize_raw_cost(
  raw_cost: &Value,
  exchange_rates: &HashMap<String, f64>,
) -> Option<PricingCost> {
  let obj = raw_cost.as_object()?;
  let currency = obj
    .get("currency")
    .and_then(|v| v.as_str())
    .map(|s| s.trim().to_ascii_uppercase())
    .unwrap_or_else(|| "USD".to_string());

  let divisor = if !currency.is_empty() && currency != "USD" {
    let rate = exchange_rates.get(&currency).copied()?;
    if !rate.is_finite() || rate <= 0.0 {
      return None;
    }
    rate
  } else {
    1.0
  };

  let scale = |v: Option<f64>| -> Option<f64> {
    let x = v?;
    if !x.is_finite() || x < 0.0 {
      return None;
    }
    Some(if divisor == 1.0 {
      x
    } else {
      ((x / divisor) * 1_000_000.0).round() / 1_000_000.0
    })
  };

  let cost = PricingCost {
    input: scale(parse_number_value(obj.get("input"))),
    output: scale(parse_number_value(obj.get("output"))),
    reasoning: scale(parse_number_value(obj.get("reasoning"))),
    cache_read: scale(parse_number_value(obj.get("cache_read"))),
    cache_write: scale(parse_number_value(obj.get("cache_write"))),
  };

  if cost.input.is_some()
    || cost.output.is_some()
    || cost.reasoning.is_some()
    || cost.cache_read.is_some()
    || cost.cache_write.is_some()
  {
    Some(cost)
  } else {
    None
  }
}

fn insert_model_with_aliases(
  target: &mut HashMap<String, CatalogModelEntry>,
  model_id: &str,
  model_name: &str,
  canonical_id: Option<&str>,
  cost: PricingCost,
  overwrite_exact: bool,
) {
  let key = normalize_lookup_key(model_id);
  if key.is_empty() {
    return;
  }
  let entry = CatalogModelEntry {
    id: model_id.to_string(),
    name: model_name.to_string(),
    cost,
  };

  if overwrite_exact || !target.contains_key(&key) {
    target.insert(key.clone(), entry.clone());
  }

  let leaf = key.rsplit_once('/').map(|(_, t)| t.to_string());
  if let Some(ref leaf_key) = leaf {
    if !leaf_key.is_empty() && !target.contains_key(leaf_key) {
      target.insert(leaf_key.clone(), entry.clone());
    }
  }

  if let Some(raw_canon) = canonical_id {
    let canon_norm = normalize_lookup_key(raw_canon);
    let canon_leaf = canon_norm
      .rsplit_once('/')
      .map(|(_, t)| t)
      .unwrap_or(&canon_norm);
    if !canon_leaf.is_empty() && !target.contains_key(canon_leaf) {
      target.insert(canon_leaf.to_string(), entry.clone());
    }
    if let Some(stripped) = strip_date_snapshot_suffix(canon_leaf) {
      target.entry(stripped).or_insert_with(|| entry.clone());
    }
  }

  let base_for_date = leaf.as_deref().unwrap_or(&key);
  if let Some(stripped) = strip_date_snapshot_suffix(base_for_date) {
    target.entry(stripped).or_insert_with(|| entry.clone());
  }
  if base_for_date.starts_with("claude-") {
    let dashed = replace_digit_dots_with_dashes(base_for_date);
    if dashed != base_for_date {
      target.entry(dashed).or_insert(entry);
    }
  }
}

pub fn merge_models_dev_style_payload(
  payload: &Value,
  official_ids: &HashSet<&str>,
  exchange_rates: &HashMap<String, f64>,
  providers: &mut HashMap<String, PersistedProviderCatalog>,
  fallback_models: &mut HashMap<String, CatalogModelEntry>,
  is_primary: bool,
) {
  let Some(root) = payload.as_object() else {
    return;
  };

  for (provider_key, provider_val) in root {
    let Some(p_obj) = provider_val.as_object() else {
      continue;
    };
    if p_obj.get("subscription").and_then(|v| v.as_bool()) == Some(true) {
      continue;
    }
    let provider_id = p_obj
      .get("id")
      .and_then(|v| v.as_str())
      .unwrap_or(provider_key);
    let provider_name = p_obj
      .get("name")
      .and_then(|v| v.as_str())
      .unwrap_or(provider_id);
    let Some(raw_models) = p_obj.get("models").and_then(|v| v.as_object()) else {
      continue;
    };

    if official_ids.contains(provider_id) {
      let provider_entry = providers
        .entry(provider_id.to_string())
        .or_insert_with(|| PersistedProviderCatalog {
          id: provider_id.to_string(),
          name: provider_name.to_string(),
          models: HashMap::new(),
        });

      for (model_key, model_val) in raw_models {
        let Some(m_obj) = model_val.as_object() else {
          continue;
        };
        let Some(raw_cost) = m_obj.get("cost") else {
          continue;
        };
        let Some(cost) = normalize_raw_cost(raw_cost, exchange_rates) else {
          continue;
        };
        let model_id = m_obj
          .get("id")
          .and_then(|v| v.as_str())
          .unwrap_or(model_key);
        let model_name = m_obj
          .get("name")
          .and_then(|v| v.as_str())
          .unwrap_or(model_id);
        let canonical = m_obj.get("canonical_model_id").and_then(|v| v.as_str());
        let deprecated = m_obj.get("status").and_then(|v| v.as_str()) == Some("deprecated");
        let overwrite = is_primary && !deprecated;
        insert_model_with_aliases(
          &mut provider_entry.models,
          model_id,
          model_name,
          canonical,
          cost,
          overwrite,
        );
      }
    } else if FALLBACK_REFERENCE_PROVIDERS.contains(&provider_id) {
      for (model_key, model_val) in raw_models {
        let Some(m_obj) = model_val.as_object() else {
          continue;
        };
        let Some(raw_cost) = m_obj.get("cost") else {
          continue;
        };
        let Some(cost) = normalize_raw_cost(raw_cost, exchange_rates) else {
          continue;
        };
        if !cost.is_non_zero() {
          continue;
        }
        let model_id = m_obj
          .get("id")
          .and_then(|v| v.as_str())
          .unwrap_or(model_key);
        let model_name = m_obj
          .get("name")
          .and_then(|v| v.as_str())
          .unwrap_or(model_id);
        let canonical = m_obj.get("canonical_model_id").and_then(|v| v.as_str());
        insert_model_with_aliases(fallback_models, model_id, model_name, canonical, cost, false);
      }
    }
  }
}

pub fn merge_openrouter_payload(
  payload: &Value,
  fallback_models: &mut HashMap<String, CatalogModelEntry>,
) {
  let Some(items) = payload.get("data").and_then(|v| v.as_array()) else {
    return;
  };
  let per_million = |val: Option<&Value>| -> Option<f64> {
    let raw = parse_number_value(val)?;
    if !raw.is_finite() || raw < 0.0 {
      return None;
    }
    Some((raw * 1_000_000.0 * 1_000_000.0).round() / 1_000_000.0)
  };

  for item in items {
    let Some(obj) = item.as_object() else {
      continue;
    };
    let Some(model_id) = obj.get("id").and_then(|v| v.as_str()) else {
      continue;
    };
    let Some(pricing) = obj.get("pricing").and_then(|v| v.as_object()) else {
      continue;
    };
    let cost = PricingCost {
      input: per_million(pricing.get("prompt")),
      output: per_million(pricing.get("completion")),
      reasoning: per_million(pricing.get("internal_reasoning")).filter(|v| *v > 0.0),
      cache_read: per_million(pricing.get("input_cache_read")),
      cache_write: per_million(pricing.get("input_cache_write")),
    };
    if !cost.is_non_zero() {
      continue;
    }
    let model_name = obj
      .get("name")
      .and_then(|v| v.as_str())
      .unwrap_or(model_id);
    insert_model_with_aliases(fallback_models, model_id, model_name, None, cost, false);
  }
}

pub fn merge_litellm_payload(
  payload: &Value,
  fallback_models: &mut HashMap<String, CatalogModelEntry>,
) {
  let Some(root) = payload.as_object() else {
    return;
  };
  let per_million = |val: Option<&Value>| -> Option<f64> {
    let raw = parse_number_value(val)?;
    if !raw.is_finite() || raw < 0.0 {
      return None;
    }
    Some((raw * 1_000_000.0 * 1_000_000.0).round() / 1_000_000.0)
  };

  for (model_key, val) in root {
    if model_key == "sample_spec" {
      continue;
    }
    let Some(obj) = val.as_object() else {
      continue;
    };
    if let Some(mode) = obj.get("mode").and_then(|v| v.as_str()) {
      if !matches!(mode, "chat" | "completion" | "responses") {
        continue;
      }
    }
    let cost = PricingCost {
      input: per_million(obj.get("input_cost_per_token")),
      output: per_million(obj.get("output_cost_per_token")),
      reasoning: per_million(obj.get("output_cost_per_reasoning_token")).filter(|v| *v > 0.0),
      cache_read: per_million(obj.get("cache_read_input_token_cost")),
      cache_write: per_million(obj.get("cache_creation_input_token_cost")),
    };
    if !cost.is_non_zero() {
      continue;
    }
    insert_model_with_aliases(fallback_models, model_key, model_key, None, cost, false);
  }
}

async fn fetch_bounded_json(
  client: &reqwest::Client,
  url: &str,
  timeout_secs: u64,
) -> Result<Value, String> {
  let resp = client
    .get(url)
    .timeout(Duration::from_secs(timeout_secs))
    .send()
    .await
    .map_err(|e| format!("GET {url} failed: {e}"))?;

  if !resp.status().is_success() {
    return Err(format!("GET {url} returned HTTP {}", resp.status()));
  }
  if let Some(len) = resp.content_length() {
    if len > MAX_CATALOG_RESPONSE_BYTES as u64 {
      return Err(format!("GET {url} response exceeds size limit"));
    }
  }

  let mut buf = Vec::new();
  let mut stream = resp.bytes_stream();
  while let Some(chunk) = stream.next().await {
    let chunk = chunk.map_err(|e| format!("Stream read error from {url}: {e}"))?;
    if buf.len().saturating_add(chunk.len()) > MAX_CATALOG_RESPONSE_BYTES {
      return Err(format!("GET {url} exceeded {MAX_CATALOG_RESPONSE_BYTES} bytes"));
    }
    buf.extend_from_slice(&chunk);
  }

  serde_json::from_slice(&buf).map_err(|e| format!("Invalid JSON from {url}: {e}"))
}

async fn fetch_exchange_rates(client: &reqwest::Client) -> HashMap<String, f64> {
  let mut rates = HashMap::from([("CNY".to_string(), 7.3), ("EUR".to_string(), 0.92)]);
  if let Ok(manifest) =
    fetch_bounded_json(client, PRIMARY_PRICING_MANIFEST_URL, MANIFEST_TIMEOUT_SECS).await
  {
    let raw_rates = manifest
      .get("newapi")
      .and_then(|n| n.get("exchangeRates"))
      .or_else(|| manifest.get("exchangeRates"))
      .and_then(|v| v.as_object());
    if let Some(map) = raw_rates {
      for (k, v) in map {
        if let Some(rate) = parse_number_value(Some(v)).filter(|r| *r > 0.0) {
          rates.insert(k.trim().to_ascii_uppercase(), rate);
        }
      }
    }
  }
  rates
}

/// Fetches and merges live pricing from `basellm/llm-metadata`, `models.dev`,
/// `openrouter.ai`, and `BerriAI/litellm`, persists the compact snapshot to
/// disk, and updates the in-memory store.
pub async fn refresh_pricing_catalog() -> Result<PricingCatalogStatus, String> {
  let _guard = refresh_mutex().lock().await;

  let client = reqwest::Client::builder()
    .user_agent("TokenArena-Desktop")
    .build()
    .map_err(|e| format!("Failed building HTTP client: {e}"))?;

  let official_ids = all_official_provider_ids();
  let (rates, primary_res, models_dev_res, openrouter_res, litellm_res) = tokio::join!(
    fetch_exchange_rates(&client),
    fetch_bounded_json(&client, PRIMARY_PRICING_CATALOG_URL, FETCH_TIMEOUT_SECS),
    fetch_bounded_json(&client, MODELS_DEV_CATALOG_URL, FETCH_TIMEOUT_SECS),
    fetch_bounded_json(&client, OPENROUTER_MODELS_URL, FETCH_TIMEOUT_SECS),
    fetch_bounded_json(&client, LITELLM_PRICES_URL, FETCH_TIMEOUT_SECS),
  );

  let mut providers: HashMap<String, PersistedProviderCatalog> = HashMap::new();
  let mut fallback_models: HashMap<String, CatalogModelEntry> = HashMap::new();
  let mut sources = Vec::new();

  if let Ok(primary) = &primary_res {
    merge_models_dev_style_payload(
      primary,
      &official_ids,
      &rates,
      &mut providers,
      &mut fallback_models,
      true,
    );
    sources.push("basellm/llm-metadata".to_string());
  }

  if let Ok(models_dev) = &models_dev_res {
    merge_models_dev_style_payload(
      models_dev,
      &official_ids,
      &rates,
      &mut providers,
      &mut fallback_models,
      sources.is_empty(),
    );
    sources.push("models.dev".to_string());
  }

  if let Ok(openrouter) = &openrouter_res {
    merge_openrouter_payload(openrouter, &mut fallback_models);
    sources.push("openrouter.ai".to_string());
  }

  if let Ok(litellm) = &litellm_res {
    merge_litellm_payload(litellm, &mut fallback_models);
    sources.push("litellm".to_string());
  }

  if sources.is_empty() || (providers.is_empty() && fallback_models.is_empty()) {
    return Err("无法连接任何远程价格目录，已继续使用本地缓存/内置价格表".to_string());
  }

  if !fallback_models.is_empty() {
    providers.insert(
      FALLBACK_PROVIDER_ID.to_string(),
      PersistedProviderCatalog {
        id: FALLBACK_PROVIDER_ID.to_string(),
        name: "Reference Catalog".to_string(),
        models: fallback_models,
      },
    );
  }

  let updated_at = Utc::now().to_rfc3339();
  let mut persisted_providers: Vec<PersistedProviderCatalog> =
    providers.values().cloned().collect();
  persisted_providers.sort_by(|a, b| a.id.cmp(&b.id));

  let snapshot = PersistedPricingSnapshot {
    version: 1,
    updated_at: updated_at.clone(),
    sources: sources.clone(),
    providers: persisted_providers,
  };

  if let Ok(serialized) = serde_json::to_string(&snapshot) {
    let _ = atomic_write_string(&get_pricing_cache_path(), &serialized);
  }

  let next_catalog = PricingCatalog {
    providers,
    builtin: builtin_pricing_map(),
    updated_at: Some(updated_at),
    sources,
  };
  let status = next_catalog.status();

  {
    let mut store = global_store().write().unwrap_or_else(|e| e.into_inner());
    store.catalog = next_catalog;
    store.memo.clear();
  }

  Ok(status)
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  #[test]
  fn builds_candidates_for_provider_prefixes_efforts_claude_versions_and_dates() {
    let c1 = build_model_lookup_candidates("anthropic/claude-4.5-sonnet-20250929:thinking");
    assert!(c1.contains(&"claude-sonnet-4-5".to_string()));

    let c2 = build_model_lookup_candidates("openai/gpt-5.4(xhigh)");
    assert!(c2.contains(&"gpt-5.4".to_string()));

    let c3 = build_model_lookup_candidates("gemini-2.5-pro-tiered-high");
    assert!(c3.contains(&"gemini-2.5-pro".to_string()));

    let c4 = build_model_lookup_candidates("deepseek-v3-2-free[1m]");
    assert!(c4.contains(&"deepseek-v3.2".to_string()));
  }

  #[test]
  fn resolves_builtin_models_and_computes_exact_cost_and_cache_savings() {
    let catalog = PricingCatalog {
      providers: HashMap::new(),
      builtin: builtin_pricing_map(),
      updated_at: None,
      sources: vec!["builtin".to_string()],
    };

    // Claude Sonnet 4.5: input=$3/M, output=$15/M, cache_read=$0.3/M, cache_write=$3.75/M
    let resolved = catalog
      .resolve_model("anthropic/claude-4.5-sonnet-20250929-thinking")
      .expect("should match claude-sonnet-4-5");
    assert_eq!(resolved.model_id, "claude-sonnet-4-5");

    let cost = estimate_cost_from_rates(
      1_000_000, // $3.00
      200_000,   // $3.00
      2_000_000, // $0.60 (saved 2M * $2.70 = $5.40)
      400_000,   // $1.50 (write premium 0.4M * $0.75 = $0.30)
      100_000,   // $1.50 (falls back to output rate $15/M)
      &resolved.cost,
    );
    assert!((cost.input_usd - 3.0).abs() < 1e-6);
    assert!((cost.output_usd - 3.0).abs() < 1e-6);
    assert!((cost.cache_read_usd - 0.6).abs() < 1e-6);
    assert!((cost.cache_creation_usd - 1.5).abs() < 1e-6);
    assert!((cost.reasoning_usd - 1.5).abs() < 1e-6);
    assert!((cost.total_usd - 9.6).abs() < 1e-6);
    // Net cache savings = $5.40 - $0.30 = $5.10
    assert!((cost.cache_saved_usd - 5.1).abs() < 1e-6);
  }

  #[test]
  fn merges_models_dev_openrouter_and_litellm_catalogs_with_priority() {
    let official_ids = all_official_provider_ids();
    let rates = HashMap::from([("CNY".to_string(), 7.3)]);
    let mut providers = HashMap::new();
    let mut fallback = HashMap::new();

    let primary = json!({
      "openai": {
        "id": "openai",
        "name": "OpenAI",
        "models": {
          "gpt-5.4": {
            "id": "gpt-5.4",
            "name": "GPT-5.4",
            "cost": { "input": 2.5, "output": 15.0, "cache_read": 0.25 }
          }
        }
      },
      "moonshotai-cn": {
        "id": "moonshotai-cn",
        "name": "Moonshot CN",
        "models": {
          "kimi-k2.5": {
            "id": "kimi-k2.5",
            "cost": { "input": 7.3, "output": 21.9, "currency": "CNY" }
          }
        }
      }
    });
    merge_models_dev_style_payload(
      &primary,
      &official_ids,
      &rates,
      &mut providers,
      &mut fallback,
      true,
    );

    let openrouter = json!({
      "data": [
        {
          "id": "custom-lab/nova-coder-v1",
          "name": "Nova Coder V1",
          "pricing": {
            "prompt": "0.0000015",
            "completion": "0.000006"
          }
        }
      ]
    });
    merge_openrouter_payload(&openrouter, &mut fallback);

    let litellm = json!({
      "sample_spec": { "input_cost_per_token": 999 },
      "other-lab/ hyper-1": {},
      "acme-coder-pro": {
        "mode": "chat",
        "input_cost_per_token": 0.0000008,
        "output_cost_per_token": 0.0000032
      }
    });
    merge_litellm_payload(&litellm, &mut fallback);

    providers.insert(
      FALLBACK_PROVIDER_ID.to_string(),
      PersistedProviderCatalog {
        id: FALLBACK_PROVIDER_ID.to_string(),
        name: "Reference Catalog".to_string(),
        models: fallback,
      },
    );

    let catalog = PricingCatalog {
      providers,
      builtin: builtin_pricing_map(),
      updated_at: Some("2026-12-24T08:00:00Z".to_string()),
      sources: vec![
        "basellm/llm-metadata".to_string(),
        "openrouter.ai".to_string(),
        "litellm".to_string(),
      ],
    };

    let kimi = catalog.resolve_model("kimi-k2.5").unwrap();
    assert!((kimi.cost.input.unwrap() - 1.0).abs() < 1e-5);
    assert!((kimi.cost.output.unwrap() - 3.0).abs() < 1e-5);

    let nova = catalog.resolve_model("custom-lab/nova-coder-v1").unwrap();
    assert!((nova.cost.input.unwrap() - 1.5).abs() < 1e-5);
    assert!((nova.cost.output.unwrap() - 6.0).abs() < 1e-5);

    let acme = catalog.resolve_model("acme-coder-pro").unwrap();
    assert!((acme.cost.input.unwrap() - 0.8).abs() < 1e-5);
    assert!((acme.cost.output.unwrap() - 3.2).abs() < 1e-5);
  }

  #[test]
  fn handles_non_ascii_cjk_and_emoji_model_names_across_all_byte_offsets_without_panicking() {
    let tricky_models = [
      "claude-4.6-聊天",
      "claude-纯文本聊天",
      "claude-4.5-sonnet-聊天-20250929",
      "claude (聊天) (high)",
      "deepseek-v3-2-推理(聊天)(xhigh)[1m]",
      "gpt-5.4-🚀-2026-12-24",
      "豆包-1.5-pro-32k-250115",
      "通义千问-max-latest",
      "聊天",
      "🚀🔥✨",
    ];
    for model in tricky_models {
      let cands = build_model_lookup_candidates(model);
      assert!(!cands.is_empty());
      let _ = estimate_model_cost(model, 1000, 500, 200, 100, 50);
    }

    assert_eq!(
      strip_date_snapshot_suffix("claude-4.5-sonnet-聊天-20250929").as_deref(),
      Some("claude-4.5-sonnet-聊天")
    );
    assert_eq!(
      strip_date_snapshot_suffix("豆包-1.5-pro-250115").as_deref(),
      Some("豆包-1.5-pro")
    );
    assert!(
      build_model_lookup_candidates("claude-sonnet-4-5 (聊天) (high)")
        .contains(&"claude-sonnet-4-5-(聊天)".to_string())
    );

    // Exhaustively test prefix lengths 0..=30 followed by 2-byte, 3-byte, and 4-byte UTF-8 chars.
    for prefix_len in 0..=30 {
      let prefix = "a".repeat(prefix_len);
      for suffix in ["é", "聊", "聊天", "纯文本聊天", "🚀", "-聊天", "-2025-聊"] {
        let sample = format!("{prefix}{suffix}");
        let _ = strip_date_snapshot_suffix(&sample);
        let _ = build_model_lookup_candidates(&sample);
      }
    }
  }
}
