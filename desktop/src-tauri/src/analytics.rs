use crate::paths::get_analytics_db_path;
use crate::pricing::{estimate_model_cost, CostBreakdown};
use chrono::{DateTime, Datelike, Duration as ChronoDuration, Local, NaiveDate, TimeZone};
use rusqlite::{params_from_iter, types::Value as SqlValue, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::time::Duration;

const SPEED_MIN_EXACT_TOKENS: u64 = 100;
const SPEED_EST_MIN_TOKENS: u64 = 200;
const SPEED_MIN_DECODE_MS: i64 = 100;
const SPEED_EST_MIN_DURATION_MS: i64 = 1000;
const SPEED_MAX_TPS: f64 = 10_000.0;
const HELD_WINDOW_MS: i64 = 1000;
const HELD_SHARE: i64 = 4;

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsageFilter {
  #[serde(default = "default_preset")]
  pub preset: String,
  pub custom_start_date: Option<String>,
  pub custom_end_date: Option<String>,
  pub source: Option<String>,
  pub model: Option<String>,
  pub project: Option<String>,
  pub session_id: Option<String>,
  pub search: Option<String>,
}

fn default_preset() -> String {
  "7d".to_string()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewSummary {
  pub total_tokens: u64,
  pub input_tokens: u64,
  pub output_tokens: u64,
  pub cached_tokens: u64,
  pub cache_creation_tokens: u64,
  pub reasoning_tokens: u64,
  pub cache_hit_rate: Option<f64>,
  pub request_count: u64,
  pub session_count: u64,
  pub active_days: u64,
  pub avg_tokens_per_request: Option<f64>,
  pub has_exact_requests: bool,
  pub median_tps: Option<f64>,
  pub speed_is_estimated: bool,
  pub speed_sample_count: u64,
  pub median_ttft_ms: Option<i64>,
  pub ttft_is_estimated: bool,
  pub ttft_sample_count: u64,
  pub avg_duration_ms: Option<i64>,
  pub timed_request_count: u64,
  pub estimated_cost_usd: f64,
  pub input_cost_usd: f64,
  pub output_cost_usd: f64,
  pub cache_read_cost_usd: f64,
  pub cache_creation_cost_usd: f64,
  pub reasoning_cost_usd: f64,
  pub cache_saved_usd: f64,
  pub priced_tokens: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrendPoint {
  pub key: String,
  pub label: String,
  pub input_tokens: u64,
  pub output_tokens: u64,
  pub cached_tokens: u64,
  pub cache_creation_tokens: u64,
  pub reasoning_tokens: u64,
  pub total_tokens: u64,
  pub requests: u64,
  pub hit_rate: Option<f64>,
  pub median_tps: Option<f64>,
  pub speed_is_estimated: bool,
  pub speed_sample_count: u64,
  pub median_ttft_ms: Option<i64>,
  pub ttft_is_estimated: bool,
  pub avg_duration_ms: Option<i64>,
  pub estimated_cost_usd: f64,
  pub input_cost_usd: f64,
  pub output_cost_usd: f64,
  pub cache_cost_usd: f64,
  pub reasoning_cost_usd: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterOptionItem {
  pub value: String,
  pub label: String,
  pub total_tokens: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterOptions {
  pub tools: Vec<FilterOptionItem>,
  pub models: Vec<FilterOptionItem>,
  pub projects: Vec<FilterOptionItem>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageOverviewResponse {
  pub has_data: bool,
  pub is_hourly: bool,
  pub generated_at: Option<String>,
  pub raw_retention_days: u64,
  pub summary: OverviewSummary,
  pub trends: Vec<TrendPoint>,
  pub filter_options: FilterOptions,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeatmapDay {
  pub date: String,
  pub tokens: u64,
  pub input_tokens: u64,
  pub output_tokens: u64,
  pub cached_tokens: u64,
  pub cache_creation_tokens: u64,
  pub reasoning_tokens: u64,
  pub requests: u64,
  pub hit_rate: Option<f64>,
  pub estimated_cost_usd: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageHeatmapResponse {
  pub from: String,
  pub to: String,
  pub days: Vec<HeatmapDay>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestLogItem {
  pub id: i64,
  pub ts_ms: i64,
  pub source: String,
  pub tool_name: String,
  pub model: String,
  pub project: String,
  pub session_id: Option<String>,
  pub input_tokens: u64,
  pub output_tokens: u64,
  pub cached_tokens: u64,
  pub cache_creation_tokens: u64,
  pub reasoning_tokens: u64,
  pub total_tokens: u64,
  pub cache_hit_rate: Option<f64>,
  pub duration_ms: Option<i64>,
  pub ttft_ms: Option<i64>,
  pub decode_ms: Option<i64>,
  pub timing_estimated: bool,
  pub tps: Option<f64>,
  pub speed_is_estimated: bool,
  pub speed_exclude_reason: Option<String>,
  pub estimated_cost_usd: Option<f64>,
  pub input_cost_usd: Option<f64>,
  pub output_cost_usd: Option<f64>,
  pub cache_read_cost_usd: Option<f64>,
  pub cache_creation_cost_usd: Option<f64>,
  pub reasoning_cost_usd: Option<f64>,
  pub matched_model: Option<String>,
  pub price_provider: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestLogsResponse {
  pub items: Vec<RequestLogItem>,
  pub total: u64,
  pub page: u64,
  pub page_size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestSessionSummary {
  pub session_id: String,
  pub request_count: u64,
  pub total_tokens: u64,
  pub input_tokens: u64,
  pub output_tokens: u64,
  pub cached_tokens: u64,
  pub cache_creation_tokens: u64,
  pub reasoning_tokens: u64,
  pub first_ts_ms: i64,
  pub last_ts_ms: i64,
  pub models: Vec<String>,
  pub median_tps: Option<f64>,
  pub speed_is_estimated: bool,
  pub median_ttft_ms: Option<i64>,
  pub ttft_is_estimated: bool,
  pub total_duration_ms: i64,
  pub estimated_cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestDetailResponse {
  pub request: RequestLogItem,
  pub session_summary: Option<RequestSessionSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionModelUsageItem {
  pub model: String,
  #[serde(default)]
  pub input_tokens: u64,
  #[serde(default)]
  pub output_tokens: u64,
  #[serde(default)]
  pub reasoning_tokens: u64,
  #[serde(default)]
  pub cached_tokens: u64,
  #[serde(default)]
  pub cache_creation_tokens: u64,
  #[serde(default)]
  pub total_tokens: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLogItem {
  pub id: i64,
  pub source: String,
  pub tool_name: String,
  pub project: String,
  pub session_hash: String,
  pub session_id: Option<String>,
  pub first_message_ms: i64,
  pub last_message_ms: i64,
  pub duration_seconds: u64,
  pub active_seconds: u64,
  pub message_count: u64,
  pub user_message_count: u64,
  pub input_tokens: u64,
  pub output_tokens: u64,
  pub cached_tokens: u64,
  pub cache_creation_tokens: u64,
  pub reasoning_tokens: u64,
  pub total_tokens: u64,
  pub primary_model: String,
  pub model_usages: Vec<SessionModelUsageItem>,
  pub cache_hit_rate: Option<f64>,
  pub median_tps: Option<f64>,
  pub speed_is_estimated: bool,
  pub median_ttft_ms: Option<i64>,
  pub ttft_is_estimated: bool,
  pub timed_duration_ms: i64,
  pub estimated_cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionsResponse {
  pub items: Vec<SessionLogItem>,
  pub total: u64,
  pub page: u64,
  pub page_size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DimensionStatRow {
  pub key: String,
  pub label: String,
  pub requests: u64,
  pub sessions: u64,
  pub input_tokens: u64,
  pub output_tokens: u64,
  pub cached_tokens: u64,
  pub cache_creation_tokens: u64,
  pub reasoning_tokens: u64,
  pub total_tokens: u64,
  pub cache_hit_rate: Option<f64>,
  pub avg_tokens_per_request: Option<f64>,
  pub share_pct: f64,
  pub median_tps: Option<f64>,
  pub speed_is_estimated: bool,
  pub speed_sample_count: u64,
  pub median_ttft_ms: Option<i64>,
  pub ttft_is_estimated: bool,
  pub avg_duration_ms: Option<i64>,
  pub estimated_cost_usd: f64,
  pub cost_share_pct: f64,
  pub has_pricing: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolStatusRow {
  pub id: String,
  pub name: String,
  pub detected: bool,
  pub buckets: u64,
  pub sessions: u64,
  pub requests: u64,
  pub total_tokens: u64,
  pub cached: bool,
  pub failed: bool,
  pub estimated_cost_usd: f64,
}

#[derive(Debug, Clone, Copy)]
struct RequestSpeedEval {
  tps: Option<f64>,
  estimated: bool,
  decode_ms: Option<i64>,
  exclude_reason: Option<&'static str>,
}

/// Evaluate single-request output speed (tok/s) following cc-switch & magpie rules:
/// - Native exact decode speed: `gen_tokens / ((duration - ttft) / 1000)` when
///   `!timing_estimated`, `ttft >= 0`, `decode >= 100ms`, `gen_tokens >= 100`,
///   `tps <= 10,000`, and not a held burst (`decode < 1000ms && ttft > 4 * decode`).
/// - Session-log / estimated speed (displayed with `≈`):
///   always divides by whole `duration` (`duration >= 1000ms` & `gen_tokens >= 200`),
///   matching cc-switch's `speed_estimate_eligible_sql` so thinking-inclusive outputs
///   or short tool-call tails never inflate tok/s by subtracting `ttft`.
fn eval_request_speed(
  output_tokens: u64,
  reasoning_tokens: u64,
  duration_ms: Option<i64>,
  ttft_ms: Option<i64>,
  timing_estimated: bool,
) -> RequestSpeedEval {
  let Some(duration) = duration_ms.filter(|&d| d > 0) else {
    return RequestSpeedEval {
      tps: None,
      estimated: timing_estimated,
      decode_ms: None,
      exclude_reason: Some("no_timing"),
    };
  };

  let decode_ms = ttft_ms.and_then(|ttft| {
    if ttft >= 0 && duration > ttft {
      Some(duration - ttft)
    } else {
      None
    }
  });

  let gen_tokens = output_tokens.saturating_add(reasoning_tokens);
  if gen_tokens == 0 {
    return RequestSpeedEval {
      tps: None,
      estimated: timing_estimated,
      decode_ms,
      exclude_reason: Some("no_output"),
    };
  }

  // Case 1: Native exact timing with TTFT.
  if !timing_estimated {
    if let (Some(ttft), Some(decode)) = (ttft_ms, decode_ms) {
      if gen_tokens < SPEED_MIN_EXACT_TOKENS {
        return RequestSpeedEval {
          tps: None,
          estimated: false,
          decode_ms: Some(decode),
          exclude_reason: Some("too_few_tokens"),
        };
      }
      if decode < SPEED_MIN_DECODE_MS {
        return RequestSpeedEval {
          tps: None,
          estimated: false,
          decode_ms: Some(decode),
          exclude_reason: Some("burst_or_short_window"),
        };
      }
      if decode < HELD_WINDOW_MS && ttft > HELD_SHARE * decode {
        return RequestSpeedEval {
          tps: None,
          estimated: false,
          decode_ms: Some(decode),
          exclude_reason: Some("held_burst"),
        };
      }
      let tps = (gen_tokens as f64) * 1000.0 / (decode as f64);
      if !tps.is_finite() || tps <= 0.0 || tps > SPEED_MAX_TPS {
        return RequestSpeedEval {
          tps: None,
          estimated: false,
          decode_ms: Some(decode),
          exclude_reason: Some("burst_or_short_window"),
        };
      }
      return RequestSpeedEval {
        tps: Some(tps),
        estimated: false,
        decode_ms: Some(decode),
        exclude_reason: None,
      };
    }
  }

  // Case 2: Whole-duration estimated speed (session-log imported timings or no TTFT).
  // Never subtract `ttft` here: session-log TTFT often includes thinking/tool-call wait
  // while `output_tokens` already counts thinking tokens, so dividing by `duration - ttft`
  // severely inflates tok/s on short visible tails.
  if gen_tokens < SPEED_EST_MIN_TOKENS {
    return RequestSpeedEval {
      tps: None,
      estimated: true,
      decode_ms,
      exclude_reason: Some("too_few_tokens"),
    };
  }
  if duration < SPEED_EST_MIN_DURATION_MS {
    return RequestSpeedEval {
      tps: None,
      estimated: true,
      decode_ms,
      exclude_reason: Some("burst_or_short_window"),
    };
  }
  let tps = (gen_tokens as f64) * 1000.0 / (duration as f64);
  if !tps.is_finite() || tps <= 0.0 || tps > SPEED_MAX_TPS {
    return RequestSpeedEval {
      tps: None,
      estimated: true,
      decode_ms,
      exclude_reason: Some("burst_or_short_window"),
    };
  }

  RequestSpeedEval {
    tps: Some(tps),
    estimated: true,
    decode_ms,
    exclude_reason: None,
  }
}

#[derive(Default)]
struct SpeedAccumulator {
  exact_tps: Vec<f64>,
  est_tps: Vec<f64>,
  exact_ttft: Vec<i64>,
  est_ttft: Vec<i64>,
  duration_sum_ms: i64,
  timed_count: u64,
}

#[derive(Debug, Clone, Copy, Default)]
struct SpeedSummary {
  median_tps: Option<f64>,
  speed_is_estimated: bool,
  speed_sample_count: u64,
  median_ttft_ms: Option<i64>,
  ttft_is_estimated: bool,
  ttft_sample_count: u64,
  avg_duration_ms: Option<i64>,
  total_duration_ms: i64,
  timed_request_count: u64,
}

impl SpeedAccumulator {
  fn observe(
    &mut self,
    output_tokens: u64,
    reasoning_tokens: u64,
    duration_ms: Option<i64>,
    ttft_ms: Option<i64>,
    timing_estimated: bool,
  ) {
    if let Some(d) = duration_ms.filter(|&v| v > 0) {
      self.duration_sum_ms = self.duration_sum_ms.saturating_add(d);
      self.timed_count += 1;
    }
    if let Some(ttft) = ttft_ms.filter(|&v| v > 0) {
      if timing_estimated {
        self.est_ttft.push(ttft);
      } else {
        self.exact_ttft.push(ttft);
      }
    }
    let eval = eval_request_speed(
      output_tokens,
      reasoning_tokens,
      duration_ms,
      ttft_ms,
      timing_estimated,
    );
    if let Some(tps) = eval.tps {
      if eval.estimated {
        self.est_tps.push(tps);
      } else {
        self.exact_tps.push(tps);
      }
    }
  }

  fn finish(mut self) -> SpeedSummary {
    let (median_tps, speed_is_estimated, speed_sample_count) = if !self.exact_tps.is_empty() {
      let n = self.exact_tps.len() as u64;
      (median_f64(&mut self.exact_tps), false, n)
    } else if !self.est_tps.is_empty() {
      let n = self.est_tps.len() as u64;
      (median_f64(&mut self.est_tps), true, n)
    } else {
      (None, false, 0)
    };

    let (median_ttft_ms, ttft_is_estimated, ttft_sample_count) = if !self.exact_ttft.is_empty() {
      let n = self.exact_ttft.len() as u64;
      (median_i64(&mut self.exact_ttft), false, n)
    } else if !self.est_ttft.is_empty() {
      let n = self.est_ttft.len() as u64;
      (median_i64(&mut self.est_ttft), true, n)
    } else {
      (None, false, 0)
    };

    let avg_duration_ms = if self.timed_count > 0 {
      Some(self.duration_sum_ms / self.timed_count as i64)
    } else {
      None
    };

    SpeedSummary {
      median_tps,
      speed_is_estimated,
      speed_sample_count,
      median_ttft_ms,
      ttft_is_estimated,
      ttft_sample_count,
      avg_duration_ms,
      total_duration_ms: self.duration_sum_ms,
      timed_request_count: self.timed_count,
    }
  }
}

fn median_f64(values: &mut [f64]) -> Option<f64> {
  if values.is_empty() {
    return None;
  }
  values.sort_by(|a, b| a.total_cmp(b));
  let mid = values.len() / 2;
  if values.len() % 2 == 1 {
    Some(values[mid])
  } else {
    Some((values[mid - 1] + values[mid]) / 2.0)
  }
}

fn median_i64(values: &mut [i64]) -> Option<i64> {
  if values.is_empty() {
    return None;
  }
  values.sort_unstable();
  let mid = values.len() / 2;
  if values.len() % 2 == 1 {
    Some(values[mid])
  } else {
    Some((values[mid - 1] + values[mid]) / 2)
  }
}

fn open_readonly_db(db_path: &Path) -> Result<Option<Connection>, String> {
  if !db_path.is_file() {
    return Ok(None);
  }
  let conn = Connection::open_with_flags(
    db_path,
    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
  )
  .map_err(|e| format!("Failed to open analytics database: {e}"))?;
  conn
    .busy_timeout(Duration::from_millis(3000))
    .map_err(|e| format!("Failed to configure SQLite busy timeout: {e}"))?;
  Ok(Some(conn))
}

fn non_empty_str(opt: &Option<String>) -> Option<&str> {
  opt
    .as_deref()
    .map(str::trim)
    .filter(|s| !s.is_empty())
}

fn i64_to_u64(v: i64) -> u64 {
  u64::try_from(v).unwrap_or(0)
}

fn compute_hit_rate(input: u64, cache_create: u64, cache_read: u64) -> Option<f64> {
  let denom = input.saturating_add(cache_create).saturating_add(cache_read);
  if denom == 0 {
    None
  } else {
    Some(cache_read as f64 / denom as f64)
  }
}

fn local_day_start_ms(date: NaiveDate) -> i64 {
  let midnight = date.and_hms_opt(0, 0, 0).expect("valid midnight");
  if let Some(dt) = Local.from_local_datetime(&midnight).earliest() {
    return dt.timestamp_millis();
  }
  // DST spring-forward gap at 00:00 (LocalResult::None): step forward minute-by-minute
  // to the first valid local instant on `date` rather than falling back to 1970-01-01.
  for mins in 1..=(24 * 60) {
    let candidate = midnight + ChronoDuration::minutes(mins);
    if let Some(dt) = Local.from_local_datetime(&candidate).earliest() {
      return dt.timestamp_millis();
    }
  }
  midnight.and_utc().timestamp_millis()
}

pub fn resolve_time_bounds(
  filter: &UsageFilter,
  now: DateTime<Local>,
) -> (Option<i64>, Option<i64>, bool) {
  let today = now.date_naive();
  let today_start = local_day_start_ms(today);
  let tomorrow_start = local_day_start_ms(today + ChronoDuration::days(1));

  match filter.preset.as_str() {
    "today" => (Some(today_start), Some(tomorrow_start), true),
    "24h" => {
      let now_ms = now.timestamp_millis();
      (Some(now_ms - 24 * 60 * 60 * 1000), Some(now_ms + 1), true)
    }
    "7d" => (
      Some(local_day_start_ms(today - ChronoDuration::days(6))),
      Some(tomorrow_start),
      false,
    ),
    "14d" => (
      Some(local_day_start_ms(today - ChronoDuration::days(13))),
      Some(tomorrow_start),
      false,
    ),
    "30d" => (
      Some(local_day_start_ms(today - ChronoDuration::days(29))),
      Some(tomorrow_start),
      false,
    ),
    "custom" => {
      let start_d = filter
        .custom_start_date
        .as_deref()
        .and_then(|s| NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok());
      let end_d = filter
        .custom_end_date
        .as_deref()
        .and_then(|s| NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok())
        .or(start_d);
      match (start_d, end_d) {
        (Some(s), Some(e)) => {
          let (min_d, max_d) = if s <= e { (s, e) } else { (e, s) };
          let is_hourly = min_d == max_d;
          (
            Some(local_day_start_ms(min_d)),
            Some(local_day_start_ms(max_d + ChronoDuration::days(1))),
            is_hourly,
          )
        }
        _ => (None, None, false),
      }
    }
    _ => (None, None, false),
  }
}

fn load_tool_names(conn: &Connection) -> HashMap<String, String> {
  let mut map = HashMap::new();
  if let Ok(mut stmt) = conn.prepare("SELECT id, name FROM tools") {
    if let Ok(rows) = stmt.query_map([], |row| {
      Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    }) {
      for row in rows.flatten() {
        map.insert(row.0, row.1);
      }
    }
  }
  map
}

fn load_meta_map(conn: &Connection) -> HashMap<String, String> {
  let mut map = HashMap::new();
  if let Ok(mut stmt) = conn.prepare("SELECT key, value FROM meta") {
    if let Ok(rows) = stmt.query_map([], |row| {
      Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    }) {
      for row in rows.flatten() {
        map.insert(row.0, row.1);
      }
    }
  }
  map
}

fn schema_version_at_least(meta: &HashMap<String, String>, min_ver: u32) -> bool {
  meta
    .get("schema_version")
    .and_then(|v| v.parse::<u32>().ok())
    .unwrap_or(1)
    >= min_ver
}

pub fn read_meta_summary() -> (Option<u64>, Option<String>) {
  read_meta_summary_from(&get_analytics_db_path())
}

pub fn read_meta_summary_from(db_path: &Path) -> (Option<u64>, Option<String>) {
  read_meta_summary_at(db_path, Local::now())
}

pub fn read_today_cost_usd() -> Option<f64> {
  read_today_cost_usd_from(&get_analytics_db_path(), Local::now())
}

pub fn read_today_cost_usd_from(db_path: &Path, now: DateTime<Local>) -> Option<f64> {
  let Ok(Some(conn)) = open_readonly_db(db_path) else {
    return None;
  };
  let today = now.date_naive();
  let today_start = local_day_start_ms(today);
  let tomorrow_start = local_day_start_ms(today + ChronoDuration::days(1));

  let Ok(mut stmt) = conn.prepare(
    "SELECT model, SUM(input_tokens), SUM(output_tokens), SUM(cached_tokens), SUM(cache_creation_tokens), SUM(reasoning_tokens) FROM buckets WHERE bucket_start_ms >= ? AND bucket_start_ms < ? GROUP BY model",
  ) else {
    return None;
  };
  let Ok(rows) = stmt.query_map([today_start, tomorrow_start], |row| {
    Ok((
      row.get::<_, String>(0)?,
      i64_to_u64(row.get::<_, i64>(1)?),
      i64_to_u64(row.get::<_, i64>(2)?),
      i64_to_u64(row.get::<_, i64>(3)?),
      i64_to_u64(row.get::<_, i64>(4)?),
      i64_to_u64(row.get::<_, i64>(5)?),
    ))
  }) else {
    return None;
  };

  let mut total_usd = 0.0;
  for (model, inp, out, cr, cw, reas) in rows.flatten() {
    if let Some((_, cost)) = estimate_model_cost(&model, inp, out, cr, cw, reas) {
      total_usd += cost.total_usd;
    }
  }
  Some(total_usd)
}

fn estimate_session_cost_usd(
  primary_model: &str,
  model_usages: &[SessionModelUsageItem],
  input_tokens: u64,
  output_tokens: u64,
  cached_tokens: u64,
  cache_creation_tokens: u64,
  reasoning_tokens: u64,
) -> Option<f64> {
  if !model_usages.is_empty() {
    let mut sum = 0.0;
    let mut any_priced = false;
    let mut any_non_zero = false;
    for usage in model_usages {
      let tot = usage
        .input_tokens
        .saturating_add(usage.output_tokens)
        .saturating_add(usage.cached_tokens)
        .saturating_add(usage.cache_creation_tokens)
        .saturating_add(usage.reasoning_tokens);
      if tot == 0 {
        continue;
      }
      any_non_zero = true;
      if let Some((_, c)) = estimate_model_cost(
        &usage.model,
        usage.input_tokens,
        usage.output_tokens,
        usage.cached_tokens,
        usage.cache_creation_tokens,
        usage.reasoning_tokens,
      ) {
        sum += c.total_usd;
        any_priced = true;
      }
    }
    if !any_non_zero {
      return Some(0.0);
    }
    if any_priced {
      return Some(sum);
    }
  }

  let tot = input_tokens
    .saturating_add(output_tokens)
    .saturating_add(cached_tokens)
    .saturating_add(cache_creation_tokens)
    .saturating_add(reasoning_tokens);
  if tot == 0 {
    return None;
  }
  estimate_model_cost(
    primary_model,
    input_tokens,
    output_tokens,
    cached_tokens,
    cache_creation_tokens,
    reasoning_tokens,
  )
  .map(|(_, c)| c.total_usd)
}

fn read_meta_summary_at(db_path: &Path, now: DateTime<Local>) -> (Option<u64>, Option<String>) {
  let Ok(Some(conn)) = open_readonly_db(db_path) else {
    return (None, None);
  };
  let meta = load_meta_map(&conn);
  let generated_at = meta.get("generated_at").cloned();
  let is_same_local_day = generated_at
    .as_deref()
    .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok())
    .map(|dt| dt.with_timezone(&Local).date_naive() == now.date_naive())
    .unwrap_or(false);
  let today = if is_same_local_day {
    meta
      .get("today_tokens")
      .and_then(|v| v.parse::<u64>().ok())
  } else {
    None
  };
  (today, generated_at)
}

fn build_where(
  ts_col: &str,
  start_ms: Option<i64>,
  end_ms: Option<i64>,
  filter: &UsageFilter,
  include_dimensions: bool,
  include_session_and_search: bool,
) -> (String, Vec<SqlValue>) {
  let mut clauses = Vec::new();
  let mut params = Vec::new();

  if let Some(s) = start_ms {
    clauses.push(format!("{ts_col} >= ?"));
    params.push(SqlValue::Integer(s));
  }
  if let Some(e) = end_ms {
    clauses.push(format!("{ts_col} < ?"));
    params.push(SqlValue::Integer(e));
  }
  if include_dimensions {
    if let Some(src) = non_empty_str(&filter.source) {
      clauses.push("source = ?".to_string());
      params.push(SqlValue::Text(src.to_string()));
    }
    if let Some(m) = non_empty_str(&filter.model) {
      clauses.push("model = ?".to_string());
      params.push(SqlValue::Text(m.to_string()));
    }
    if let Some(p) = non_empty_str(&filter.project) {
      clauses.push("project = ?".to_string());
      params.push(SqlValue::Text(p.to_string()));
    }
  }
  if include_session_and_search {
    if let Some(sid) = non_empty_str(&filter.session_id) {
      clauses.push("session_id = ?".to_string());
      params.push(SqlValue::Text(sid.to_string()));
    }
    if let Some(q) = non_empty_str(&filter.search) {
      let pat = format!("%{}%", q.to_lowercase());
      clauses.push(
        "(LOWER(model) LIKE ? OR LOWER(project) LIKE ? OR LOWER(COALESCE(session_id, '')) LIKE ? OR LOWER(source) LIKE ?)"
          .to_string(),
      );
      params.push(SqlValue::Text(pat.clone()));
      params.push(SqlValue::Text(pat.clone()));
      params.push(SqlValue::Text(pat.clone()));
      params.push(SqlValue::Text(pat));
    }
  }

  if clauses.is_empty() {
    ("".to_string(), params)
  } else {
    (format!(" WHERE {}", clauses.join(" AND ")), params)
  }
}

fn slot_key_and_label(ts_ms: i64, is_hourly: bool, multi_day_hourly: bool) -> Option<(String, String)> {
  let dt = Local.timestamp_millis_opt(ts_ms).single()?;
  if is_hourly {
    let key = dt.format("%Y-%m-%d %H:00").to_string();
    let label = if multi_day_hourly && dt.format("%H").to_string() == "00" {
      dt.format("%m-%d").to_string()
    } else {
      dt.format("%H:00").to_string()
    };
    Some((key, label))
  } else {
    let key = dt.format("%Y-%m-%d").to_string();
    let label = dt.format("%m-%d").to_string();
    Some((key, label))
  }
}

fn empty_trend_point(key: String, label: String) -> TrendPoint {
  TrendPoint {
    key,
    label,
    input_tokens: 0,
    output_tokens: 0,
    cached_tokens: 0,
    cache_creation_tokens: 0,
    reasoning_tokens: 0,
    total_tokens: 0,
    requests: 0,
    hit_rate: None,
    median_tps: None,
    speed_is_estimated: false,
    speed_sample_count: 0,
    median_ttft_ms: None,
    ttft_is_estimated: false,
    avg_duration_ms: None,
    estimated_cost_usd: 0.0,
    input_cost_usd: 0.0,
    output_cost_usd: 0.0,
    cache_cost_usd: 0.0,
    reasoning_cost_usd: 0.0,
  }
}

fn build_empty_slots(
  filter: &UsageFilter,
  now: DateTime<Local>,
  start_ms: Option<i64>,
  end_ms: Option<i64>,
  is_hourly: bool,
) -> BTreeMap<String, TrendPoint> {
  let mut slots = BTreeMap::new();
  if is_hourly {
    if let (Some(s), Some(e)) = (start_ms, end_ms) {
      let multi_day = filter.preset == "24h";
      // Iterate from local start `s` in 1-hour steps instead of UTC-truncating `s`,
      // so half-hour/quarter-hour offsets (e.g. UTC+05:30) never emit a phantom previous-day slot.
      let mut cur = s;
      let limit = e;
      let mut guard = 0;
      while cur < limit && guard < 48 {
        if let Some((key, label)) = slot_key_and_label(cur, true, multi_day) {
          slots
            .entry(key.clone())
            .or_insert_with(|| empty_trend_point(key, label));
        }
        cur += 3_600_000;
        guard += 1;
      }
    }
  } else if matches!(filter.preset.as_str(), "7d" | "14d" | "30d" | "custom") {
    if let (Some(s), Some(e)) = (start_ms, end_ms) {
      let start_dt = Local
        .timestamp_millis_opt(s)
        .single()
        .map(|d| d.date_naive())
        .unwrap_or_else(|| now.date_naive());
      let end_dt = Local
        .timestamp_millis_opt(e - 1)
        .single()
        .map(|d| d.date_naive())
        .unwrap_or_else(|| now.date_naive());
      let span = (end_dt - start_dt).num_days();
      if (0..=90).contains(&span) {
        for offset in 0..=span {
          let day = start_dt + ChronoDuration::days(offset);
          let key = day.format("%Y-%m-%d").to_string();
          let label = day.format("%m-%d").to_string();
          slots.insert(key.clone(), empty_trend_point(key, label));
        }
      }
    }
  }
  slots
}

pub fn query_overview(filter: &UsageFilter) -> Result<UsageOverviewResponse, String> {
  query_overview_from(&get_analytics_db_path(), filter, Local::now())
}

pub fn query_overview_from(
  db_path: &Path,
  filter: &UsageFilter,
  now: DateTime<Local>,
) -> Result<UsageOverviewResponse, String> {
  let Some(conn) = open_readonly_db(db_path)? else {
    return Ok(UsageOverviewResponse {
      has_data: false,
      is_hourly: filter.preset == "today" || filter.preset == "24h",
      generated_at: None,
      raw_retention_days: 90,
      summary: OverviewSummary {
        total_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
        cached_tokens: 0,
        cache_creation_tokens: 0,
        reasoning_tokens: 0,
        cache_hit_rate: None,
        request_count: 0,
        session_count: 0,
        active_days: 0,
        avg_tokens_per_request: None,
        has_exact_requests: false,
        median_tps: None,
        speed_is_estimated: false,
        speed_sample_count: 0,
        median_ttft_ms: None,
        ttft_is_estimated: false,
        ttft_sample_count: 0,
        avg_duration_ms: None,
        timed_request_count: 0,
        estimated_cost_usd: 0.0,
        input_cost_usd: 0.0,
        output_cost_usd: 0.0,
        cache_read_cost_usd: 0.0,
        cache_creation_cost_usd: 0.0,
        reasoning_cost_usd: 0.0,
        cache_saved_usd: 0.0,
        priced_tokens: 0,
      },
      trends: Vec::new(),
      filter_options: FilterOptions {
        tools: Vec::new(),
        models: Vec::new(),
        projects: Vec::new(),
      },
    });
  };

  let meta = load_meta_map(&conn);
  let has_v2 = schema_version_at_least(&meta, 2);
  let generated_at = meta.get("generated_at").cloned();
  let raw_retention_days = meta
    .get("raw_retention_days")
    .and_then(|v| v.parse::<u64>().ok())
    .unwrap_or(90);
  let tool_names = load_tool_names(&conn);

  let (start_ms, end_ms, is_hourly) = resolve_time_bounds(filter, now);
  let multi_day_hourly = filter.preset == "24h";
  let session_filtered = non_empty_str(&filter.session_id).is_some();

  let mut slots = build_empty_slots(filter, now, start_ms, end_ms, is_hourly);
  let mut slot_speeds: HashMap<String, SpeedAccumulator> = HashMap::new();
  let mut global_speed = SpeedAccumulator::default();

  let mut total_tokens = 0u64;
  let mut input_tokens = 0u64;
  let mut output_tokens = 0u64;
  let mut cached_tokens = 0u64;
  let mut cache_creation_tokens = 0u64;
  let mut reasoning_tokens = 0u64;
  let mut request_count = 0u64;
  let mut request_tokens_total = 0u64;
  let mut active_days_set = HashSet::new();
  let mut global_cost = CostBreakdown::default();
  let mut priced_tokens = 0u64;

  let mut observe_cost = |model: &str,
                          inp: u64,
                          out: u64,
                          cr: u64,
                          cw: u64,
                          reas: u64,
                          tot: u64,
                          slot: Option<&mut TrendPoint>| {
    if let Some((_, c)) = estimate_model_cost(model, inp, out, cr, cw, reas) {
      global_cost.total_usd += c.total_usd;
      global_cost.input_usd += c.input_usd;
      global_cost.output_usd += c.output_usd;
      global_cost.cache_read_usd += c.cache_read_usd;
      global_cost.cache_creation_usd += c.cache_creation_usd;
      global_cost.reasoning_usd += c.reasoning_usd;
      global_cost.cache_saved_usd += c.cache_saved_usd;
      priced_tokens = priced_tokens.saturating_add(tot);
      if let Some(pt) = slot {
        pt.estimated_cost_usd += c.total_usd;
        pt.input_cost_usd += c.input_usd;
        pt.output_cost_usd += c.output_usd;
        pt.cache_cost_usd += c.cache_read_usd + c.cache_creation_usd;
        pt.reasoning_cost_usd += c.reasoning_usd;
      }
    }
  };

  if session_filtered {
    let (where_sql, params) = build_where("ts_ms", start_ms, end_ms, filter, true, true);
    let timing_cols = if has_v2 {
      "duration_ms, ttft_ms, timing_estimated"
    } else {
      "NULL, NULL, 0"
    };
    let sql = format!(
      "SELECT ts_ms, model, input_tokens, output_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens, total_tokens, {timing_cols} FROM requests{where_sql}"
    );
    let mut stmt = conn
      .prepare(&sql)
      .map_err(|e| format!("Failed preparing session overview query: {e}"))?;
    let rows = stmt
      .query_map(params_from_iter(params), |row| {
        Ok((
          row.get::<_, i64>(0)?,
          row.get::<_, String>(1)?,
          i64_to_u64(row.get::<_, i64>(2)?),
          i64_to_u64(row.get::<_, i64>(3)?),
          i64_to_u64(row.get::<_, i64>(4)?),
          i64_to_u64(row.get::<_, i64>(5)?),
          i64_to_u64(row.get::<_, i64>(6)?),
          i64_to_u64(row.get::<_, i64>(7)?),
          row.get::<_, Option<i64>>(8)?,
          row.get::<_, Option<i64>>(9)?,
          row.get::<_, i64>(10)? != 0,
        ))
      })
      .map_err(|e| format!("Failed querying session overview: {e}"))?;

    for row in rows.flatten() {
      let (ts, model, inp, out, cr, cw, reas, tot, dur, ttft, est) = row;
      request_count += 1;
      input_tokens = input_tokens.saturating_add(inp);
      output_tokens = output_tokens.saturating_add(out);
      cached_tokens = cached_tokens.saturating_add(cr);
      cache_creation_tokens = cache_creation_tokens.saturating_add(cw);
      reasoning_tokens = reasoning_tokens.saturating_add(reas);
      total_tokens = total_tokens.saturating_add(tot);
      request_tokens_total = request_tokens_total.saturating_add(tot);
      global_speed.observe(out, reas, dur, ttft, est);
      if let Some(dt) = Local.timestamp_millis_opt(ts).single() {
        active_days_set.insert(dt.format("%Y-%m-%d").to_string());
      }
      if let Some((key, label)) = slot_key_and_label(ts, is_hourly, multi_day_hourly) {
        let entry = slots
          .entry(key.clone())
          .or_insert_with(|| empty_trend_point(key.clone(), label));
        entry.input_tokens = entry.input_tokens.saturating_add(inp);
        entry.output_tokens = entry.output_tokens.saturating_add(out);
        entry.cached_tokens = entry.cached_tokens.saturating_add(cr);
        entry.cache_creation_tokens = entry.cache_creation_tokens.saturating_add(cw);
        entry.reasoning_tokens = entry.reasoning_tokens.saturating_add(reas);
        entry.total_tokens = entry.total_tokens.saturating_add(tot);
        entry.requests += 1;
        observe_cost(&model, inp, out, cr, cw, reas, tot, Some(entry));
        slot_speeds
          .entry(key)
          .or_default()
          .observe(out, reas, dur, ttft, est);
      } else {
        observe_cost(&model, inp, out, cr, cw, reas, tot, None);
      }
    }
  } else {
    let (where_sql, params) =
      build_where("bucket_start_ms", start_ms, end_ms, filter, true, false);
    let sql = format!(
      "SELECT bucket_start_ms, model, input_tokens, output_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens, total_tokens FROM buckets{where_sql}"
    );
    let mut stmt = conn
      .prepare(&sql)
      .map_err(|e| format!("Failed preparing bucket overview query: {e}"))?;
    let rows = stmt
      .query_map(params_from_iter(params), |row| {
        Ok((
          row.get::<_, i64>(0)?,
          row.get::<_, String>(1)?,
          i64_to_u64(row.get::<_, i64>(2)?),
          i64_to_u64(row.get::<_, i64>(3)?),
          i64_to_u64(row.get::<_, i64>(4)?),
          i64_to_u64(row.get::<_, i64>(5)?),
          i64_to_u64(row.get::<_, i64>(6)?),
          i64_to_u64(row.get::<_, i64>(7)?),
        ))
      })
      .map_err(|e| format!("Failed querying bucket overview: {e}"))?;

    for row in rows.flatten() {
      let (ts, model, inp, out, cr, cw, reas, tot) = row;
      input_tokens = input_tokens.saturating_add(inp);
      output_tokens = output_tokens.saturating_add(out);
      cached_tokens = cached_tokens.saturating_add(cr);
      cache_creation_tokens = cache_creation_tokens.saturating_add(cw);
      reasoning_tokens = reasoning_tokens.saturating_add(reas);
      total_tokens = total_tokens.saturating_add(tot);
      if let Some(dt) = Local.timestamp_millis_opt(ts).single() {
        active_days_set.insert(dt.format("%Y-%m-%d").to_string());
      }
      if let Some((key, label)) = slot_key_and_label(ts, is_hourly, multi_day_hourly) {
        let entry = slots
          .entry(key.clone())
          .or_insert_with(|| empty_trend_point(key, label));
        entry.input_tokens = entry.input_tokens.saturating_add(inp);
        entry.output_tokens = entry.output_tokens.saturating_add(out);
        entry.cached_tokens = entry.cached_tokens.saturating_add(cr);
        entry.cache_creation_tokens = entry.cache_creation_tokens.saturating_add(cw);
        entry.reasoning_tokens = entry.reasoning_tokens.saturating_add(reas);
        entry.total_tokens = entry.total_tokens.saturating_add(tot);
        observe_cost(&model, inp, out, cr, cw, reas, tot, Some(entry));
      } else {
        observe_cost(&model, inp, out, cr, cw, reas, tot, None);
      }
    }

    // Count exact requests, sum request-scoped total_tokens, and accumulate speed/TTFT metrics.
    let (req_where, req_params) = build_where("ts_ms", start_ms, end_ms, filter, true, false);
    let timing_cols = if has_v2 {
      "output_tokens, reasoning_tokens, duration_ms, ttft_ms, timing_estimated"
    } else {
      "output_tokens, reasoning_tokens, NULL, NULL, 0"
    };
    let req_sql = format!("SELECT ts_ms, total_tokens, {timing_cols} FROM requests{req_where}");
    let mut req_stmt = conn
      .prepare(&req_sql)
      .map_err(|e| format!("Failed preparing request count query: {e}"))?;
    let req_rows = req_stmt
      .query_map(params_from_iter(req_params), |row| {
        Ok((
          row.get::<_, i64>(0)?,
          i64_to_u64(row.get::<_, i64>(1)?),
          i64_to_u64(row.get::<_, i64>(2)?),
          i64_to_u64(row.get::<_, i64>(3)?),
          row.get::<_, Option<i64>>(4)?,
          row.get::<_, Option<i64>>(5)?,
          row.get::<_, i64>(6)? != 0,
        ))
      })
      .map_err(|e| format!("Failed querying request counts: {e}"))?;
    for (ts, req_tot, out, reas, dur, ttft, est) in req_rows.flatten() {
      request_count += 1;
      request_tokens_total = request_tokens_total.saturating_add(req_tot);
      global_speed.observe(out, reas, dur, ttft, est);
      if let Some((key, label)) = slot_key_and_label(ts, is_hourly, multi_day_hourly) {
        let entry = slots
          .entry(key.clone())
          .or_insert_with(|| empty_trend_point(key.clone(), label));
        entry.requests += 1;
        slot_speeds
          .entry(key)
          .or_default()
          .observe(out, reas, dur, ttft, est);
      }
    }
  }

  let global_speed_summary = global_speed.finish();
  let trends: Vec<TrendPoint> = slots
    .into_values()
    .map(|mut pt| {
      pt.hit_rate = compute_hit_rate(pt.input_tokens, pt.cache_creation_tokens, pt.cached_tokens);
      if let Some(acc) = slot_speeds.remove(&pt.key) {
        let s = acc.finish();
        pt.median_tps = s.median_tps;
        pt.speed_is_estimated = s.speed_is_estimated;
        pt.speed_sample_count = s.speed_sample_count;
        pt.median_ttft_ms = s.median_ttft_ms;
        pt.ttft_is_estimated = s.ttft_is_estimated;
        pt.avg_duration_ms = s.avg_duration_ms;
      }
      pt
    })
    .collect();

  // Session count in window.
  let session_count: u64 = if session_filtered {
    if request_count > 0 { 1 } else { 0 }
  } else {
    let mut sess_clauses = Vec::new();
    let mut sess_params = Vec::new();
    if let Some(s) = start_ms {
      sess_clauses.push("last_message_ms >= ?".to_string());
      sess_params.push(SqlValue::Integer(s));
    }
    if let Some(e) = end_ms {
      sess_clauses.push("last_message_ms < ?".to_string());
      sess_params.push(SqlValue::Integer(e));
    }
    if let Some(src) = non_empty_str(&filter.source) {
      sess_clauses.push("source = ?".to_string());
      sess_params.push(SqlValue::Text(src.to_string()));
    }
    if let Some(p) = non_empty_str(&filter.project) {
      sess_clauses.push("project = ?".to_string());
      sess_params.push(SqlValue::Text(p.to_string()));
    }
    if let Some(m) = non_empty_str(&filter.model) {
      sess_clauses.push("primary_model = ?".to_string());
      sess_params.push(SqlValue::Text(m.to_string()));
    }
    let where_sql = if sess_clauses.is_empty() {
      String::new()
    } else {
      format!(" WHERE {}", sess_clauses.join(" AND "))
    };
    let sql = format!("SELECT COUNT(*) FROM sessions{where_sql}");
    i64_to_u64(
      conn
        .query_row(&sql, params_from_iter(sess_params), |row| row.get::<_, i64>(0))
        .unwrap_or(0),
    )
  };

  // Filter options within current time bounds (ignoring dimension locks so user can switch).
  let (opt_where, opt_params) =
    build_where("bucket_start_ms", start_ms, end_ms, filter, false, false);
  let load_options = |col: &str, is_tool: bool| -> Vec<FilterOptionItem> {
    let sql = format!(
      "SELECT {col}, SUM(total_tokens) AS tot FROM buckets{opt_where} GROUP BY {col} ORDER BY tot DESC LIMIT 100"
    );
    let Ok(mut stmt) = conn.prepare(&sql) else {
      return Vec::new();
    };
    let Ok(rows) = stmt.query_map(params_from_iter(opt_params.clone()), |row| {
      Ok((row.get::<_, String>(0)?, i64_to_u64(row.get::<_, i64>(1)?)))
    }) else {
      return Vec::new();
    };
    rows
      .flatten()
      .map(|(val, tot)| FilterOptionItem {
        label: if is_tool {
          tool_names.get(&val).cloned().unwrap_or_else(|| val.clone())
        } else {
          val.clone()
        },
        value: val,
        total_tokens: tot,
      })
      .collect()
  };

  let cache_hit_rate = compute_hit_rate(input_tokens, cache_creation_tokens, cached_tokens);
  let avg_tokens_per_request = if request_count > 0 {
    Some(request_tokens_total as f64 / request_count as f64)
  } else {
    None
  };

  Ok(UsageOverviewResponse {
    has_data: true,
    is_hourly,
    generated_at,
    raw_retention_days,
    summary: OverviewSummary {
      total_tokens,
      input_tokens,
      output_tokens,
      cached_tokens,
      cache_creation_tokens,
      reasoning_tokens,
      cache_hit_rate,
      request_count,
      session_count,
      active_days: active_days_set.len() as u64,
      avg_tokens_per_request,
      has_exact_requests: request_count > 0,
      median_tps: global_speed_summary.median_tps,
      speed_is_estimated: global_speed_summary.speed_is_estimated,
      speed_sample_count: global_speed_summary.speed_sample_count,
      median_ttft_ms: global_speed_summary.median_ttft_ms,
      ttft_is_estimated: global_speed_summary.ttft_is_estimated,
      ttft_sample_count: global_speed_summary.ttft_sample_count,
      avg_duration_ms: global_speed_summary.avg_duration_ms,
      timed_request_count: global_speed_summary.timed_request_count,
      estimated_cost_usd: global_cost.total_usd,
      input_cost_usd: global_cost.input_usd,
      output_cost_usd: global_cost.output_usd,
      cache_read_cost_usd: global_cost.cache_read_usd,
      cache_creation_cost_usd: global_cost.cache_creation_usd,
      reasoning_cost_usd: global_cost.reasoning_usd,
      cache_saved_usd: global_cost.cache_saved_usd,
      priced_tokens,
    },
    trends,
    filter_options: FilterOptions {
      tools: load_options("source", true),
      models: load_options("model", false),
      projects: load_options("project", false),
    },
  })
}

pub fn query_heatmap(filter: &UsageFilter) -> Result<UsageHeatmapResponse, String> {
  query_heatmap_from(&get_analytics_db_path(), filter, Local::now())
}

pub fn query_heatmap_from(
  db_path: &Path,
  filter: &UsageFilter,
  now: DateTime<Local>,
) -> Result<UsageHeatmapResponse, String> {
  let today = now.date_naive();
  let weekday_offset = today.weekday().num_days_from_monday() as i64;
  let this_monday = today - ChronoDuration::days(weekday_offset);
  let since_date = this_monday - ChronoDuration::weeks(52);
  let since_ms = local_day_start_ms(since_date);
  let tomorrow_ms = local_day_start_ms(today + ChronoDuration::days(1));

  let from_str = since_date.format("%Y-%m-%d").to_string();
  let to_str = today.format("%Y-%m-%d").to_string();

  let Some(conn) = open_readonly_db(db_path)? else {
    return Ok(UsageHeatmapResponse {
      from: from_str,
      to: to_str,
      days: Vec::new(),
    });
  };

  let mut days_map: BTreeMap<String, HeatmapDay> = BTreeMap::new();
  let session_filtered = non_empty_str(&filter.session_id).is_some();

  if session_filtered {
    let (where_sql, params) =
      build_where("ts_ms", Some(since_ms), Some(tomorrow_ms), filter, true, true);
    let sql = format!(
      "SELECT ts_ms, model, input_tokens, output_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens, total_tokens FROM requests{where_sql}"
    );
    let mut stmt = conn
      .prepare(&sql)
      .map_err(|e| format!("Failed preparing heatmap session query: {e}"))?;
    let rows = stmt
      .query_map(params_from_iter(params), |row| {
        Ok((
          row.get::<_, i64>(0)?,
          row.get::<_, String>(1)?,
          i64_to_u64(row.get::<_, i64>(2)?),
          i64_to_u64(row.get::<_, i64>(3)?),
          i64_to_u64(row.get::<_, i64>(4)?),
          i64_to_u64(row.get::<_, i64>(5)?),
          i64_to_u64(row.get::<_, i64>(6)?),
          i64_to_u64(row.get::<_, i64>(7)?),
        ))
      })
      .map_err(|e| format!("Failed querying heatmap session rows: {e}"))?;
    for row in rows.flatten() {
      let (ts, model, inp, out, cr, cw, reas, tot) = row;
      if let Some(dt) = Local.timestamp_millis_opt(ts).single() {
        let key = dt.format("%Y-%m-%d").to_string();
        let entry = days_map.entry(key.clone()).or_insert(HeatmapDay {
          date: key,
          tokens: 0,
          input_tokens: 0,
          output_tokens: 0,
          cached_tokens: 0,
          cache_creation_tokens: 0,
          reasoning_tokens: 0,
          requests: 0,
          hit_rate: None,
          estimated_cost_usd: 0.0,
        });
        entry.input_tokens = entry.input_tokens.saturating_add(inp);
        entry.output_tokens = entry.output_tokens.saturating_add(out);
        entry.cached_tokens = entry.cached_tokens.saturating_add(cr);
        entry.cache_creation_tokens = entry.cache_creation_tokens.saturating_add(cw);
        entry.reasoning_tokens = entry.reasoning_tokens.saturating_add(reas);
        entry.tokens = entry.tokens.saturating_add(tot);
        entry.requests += 1;
        if let Some((_, c)) = estimate_model_cost(&model, inp, out, cr, cw, reas) {
          entry.estimated_cost_usd += c.total_usd;
        }
      }
    }
  } else {
    let (where_sql, params) = build_where(
      "bucket_start_ms",
      Some(since_ms),
      Some(tomorrow_ms),
      filter,
      true,
      false,
    );
    let sql = format!(
      "SELECT bucket_start_ms, model, input_tokens, output_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens, total_tokens FROM buckets{where_sql}"
    );
    let mut stmt = conn
      .prepare(&sql)
      .map_err(|e| format!("Failed preparing heatmap query: {e}"))?;
    let rows = stmt
      .query_map(params_from_iter(params), |row| {
        Ok((
          row.get::<_, i64>(0)?,
          row.get::<_, String>(1)?,
          i64_to_u64(row.get::<_, i64>(2)?),
          i64_to_u64(row.get::<_, i64>(3)?),
          i64_to_u64(row.get::<_, i64>(4)?),
          i64_to_u64(row.get::<_, i64>(5)?),
          i64_to_u64(row.get::<_, i64>(6)?),
          i64_to_u64(row.get::<_, i64>(7)?),
        ))
      })
      .map_err(|e| format!("Failed querying heatmap rows: {e}"))?;
    for row in rows.flatten() {
      let (ts, model, inp, out, cr, cw, reas, tot) = row;
      if let Some(dt) = Local.timestamp_millis_opt(ts).single() {
        let key = dt.format("%Y-%m-%d").to_string();
        let entry = days_map.entry(key.clone()).or_insert(HeatmapDay {
          date: key,
          tokens: 0,
          input_tokens: 0,
          output_tokens: 0,
          cached_tokens: 0,
          cache_creation_tokens: 0,
          reasoning_tokens: 0,
          requests: 0,
          hit_rate: None,
          estimated_cost_usd: 0.0,
        });
        entry.input_tokens = entry.input_tokens.saturating_add(inp);
        entry.output_tokens = entry.output_tokens.saturating_add(out);
        entry.cached_tokens = entry.cached_tokens.saturating_add(cr);
        entry.cache_creation_tokens = entry.cache_creation_tokens.saturating_add(cw);
        entry.reasoning_tokens = entry.reasoning_tokens.saturating_add(reas);
        entry.tokens = entry.tokens.saturating_add(tot);
        if let Some((_, c)) = estimate_model_cost(&model, inp, out, cr, cw, reas) {
          entry.estimated_cost_usd += c.total_usd;
        }
      }
    }

    let (req_where, req_params) =
      build_where("ts_ms", Some(since_ms), Some(tomorrow_ms), filter, true, false);
    let req_sql = format!("SELECT ts_ms FROM requests{req_where}");
    let mut req_stmt = conn
      .prepare(&req_sql)
      .map_err(|e| format!("Failed preparing heatmap request query: {e}"))?;
    let req_rows = req_stmt
      .query_map(params_from_iter(req_params), |row| row.get::<_, i64>(0))
      .map_err(|e| format!("Failed querying heatmap request rows: {e}"))?;
    for ts in req_rows.flatten() {
      if let Some(dt) = Local.timestamp_millis_opt(ts).single() {
        let key = dt.format("%Y-%m-%d").to_string();
        let entry = days_map.entry(key.clone()).or_insert(HeatmapDay {
          date: key,
          tokens: 0,
          input_tokens: 0,
          output_tokens: 0,
          cached_tokens: 0,
          cache_creation_tokens: 0,
          reasoning_tokens: 0,
          requests: 0,
          hit_rate: None,
          estimated_cost_usd: 0.0,
        });
        entry.requests += 1;
      }
    }
  }

  let days = days_map
    .into_values()
    .map(|mut d| {
      d.hit_rate = compute_hit_rate(d.input_tokens, d.cache_creation_tokens, d.cached_tokens);
      d
    })
    .collect();

  Ok(UsageHeatmapResponse {
    from: from_str,
    to: to_str,
    days,
  })
}

fn map_request_row(
  row: &rusqlite::Row<'_>,
  tool_names: &HashMap<String, String>,
) -> rusqlite::Result<RequestLogItem> {
  let source: String = row.get(2)?;
  let model: String = row.get(3)?;
  let input_tokens = row.get::<_, i64>(6)? as u64;
  let output_tokens = row.get::<_, i64>(7)? as u64;
  let cached_tokens = row.get::<_, i64>(8)? as u64;
  let cache_creation_tokens = row.get::<_, i64>(9)? as u64;
  let reasoning_tokens = row.get::<_, i64>(10)? as u64;
  let total_tokens = row.get::<_, i64>(11)? as u64;
  let duration_ms = row.get::<_, Option<i64>>(12)?;
  let ttft_ms = row.get::<_, Option<i64>>(13)?;
  let timing_estimated = row.get::<_, i64>(14)? != 0;
  let speed = eval_request_speed(
    output_tokens,
    reasoning_tokens,
    duration_ms,
    ttft_ms,
    timing_estimated,
  );
  let cost_eval = estimate_model_cost(
    &model,
    input_tokens,
    output_tokens,
    cached_tokens,
    cache_creation_tokens,
    reasoning_tokens,
  );
  Ok(RequestLogItem {
    id: row.get(0)?,
    ts_ms: row.get(1)?,
    tool_name: tool_names
      .get(&source)
      .cloned()
      .unwrap_or_else(|| source.clone()),
    source,
    model,
    project: row.get(4)?,
    session_id: row.get(5)?,
    input_tokens,
    output_tokens,
    cached_tokens,
    cache_creation_tokens,
    reasoning_tokens,
    total_tokens,
    cache_hit_rate: compute_hit_rate(input_tokens, cache_creation_tokens, cached_tokens),
    duration_ms,
    ttft_ms,
    decode_ms: speed.decode_ms,
    timing_estimated,
    tps: speed.tps,
    speed_is_estimated: speed.estimated,
    speed_exclude_reason: speed.exclude_reason.map(str::to_string),
    estimated_cost_usd: cost_eval.as_ref().map(|(_, c)| c.total_usd),
    input_cost_usd: cost_eval.as_ref().map(|(_, c)| c.input_usd),
    output_cost_usd: cost_eval.as_ref().map(|(_, c)| c.output_usd),
    cache_read_cost_usd: cost_eval.as_ref().map(|(_, c)| c.cache_read_usd),
    cache_creation_cost_usd: cost_eval.as_ref().map(|(_, c)| c.cache_creation_usd),
    reasoning_cost_usd: cost_eval.as_ref().map(|(_, c)| c.reasoning_usd),
    matched_model: cost_eval.as_ref().map(|(m, _)| m.model_id.clone()),
    price_provider: cost_eval.as_ref().map(|(m, _)| m.provider_name.clone()),
  })
}

pub fn query_requests(
  filter: &UsageFilter,
  sort_by: &str,
  sort_dir: &str,
  page: u64,
  page_size: u64,
) -> Result<RequestLogsResponse, String> {
  query_requests_from(
    &get_analytics_db_path(),
    filter,
    sort_by,
    sort_dir,
    page,
    page_size,
    Local::now(),
  )
}

pub fn query_requests_from(
  db_path: &Path,
  filter: &UsageFilter,
  sort_by: &str,
  sort_dir: &str,
  page: u64,
  page_size: u64,
  now: DateTime<Local>,
) -> Result<RequestLogsResponse, String> {
  let safe_page = page.max(1);
  let safe_size = page_size.clamp(10, 100);
  let Some(conn) = open_readonly_db(db_path)? else {
    return Ok(RequestLogsResponse {
      items: Vec::new(),
      total: 0,
      page: safe_page,
      page_size: safe_size,
    });
  };

  let meta = load_meta_map(&conn);
  let has_v2 = schema_version_at_least(&meta, 2);
  let tool_names = load_tool_names(&conn);
  let (start_ms, end_ms, _) = resolve_time_bounds(filter, now);
  let (where_sql, params) = build_where("ts_ms", start_ms, end_ms, filter, true, true);

  let count_sql = format!("SELECT COUNT(*) FROM requests{where_sql}");
  let total = conn
    .query_row(&count_sql, params_from_iter(params.clone()), |row| {
      row.get::<_, i64>(0)
    })
    .map_err(|e| format!("Failed counting requests: {e}"))? as u64;

  let dir = if sort_dir.eq_ignore_ascii_case("asc") {
    "ASC"
  } else {
    "DESC"
  };

  let speed_expr = "CASE \
    WHEN timing_estimated = 0 AND ttft_ms IS NOT NULL AND ttft_ms >= 0 AND duration_ms > ttft_ms \
      AND (output_tokens + reasoning_tokens) >= 100 \
      AND (duration_ms - ttft_ms) >= 100 \
      AND NOT ((duration_ms - ttft_ms) < 1000 AND ttft_ms > 4 * (duration_ms - ttft_ms)) \
      AND (output_tokens + reasoning_tokens) * 1000.0 <= 10000.0 * (duration_ms - ttft_ms) \
      THEN (output_tokens + reasoning_tokens) * 1000.0 / (duration_ms - ttft_ms) \
    WHEN timing_estimated = 1 AND ttft_ms IS NOT NULL AND ttft_ms >= 0 \
      AND (duration_ms - ttft_ms) >= 1000 \
      AND (output_tokens + reasoning_tokens) >= 100 \
      AND (output_tokens + reasoning_tokens) * 1000.0 <= 10000.0 * (duration_ms - ttft_ms) \
      THEN (output_tokens + reasoning_tokens) * 1000.0 / (duration_ms - ttft_ms) \
    WHEN duration_ms >= 1000 AND (output_tokens + reasoning_tokens) >= 200 \
      AND (output_tokens + reasoning_tokens) * 1000.0 <= 10000.0 * duration_ms \
      THEN (output_tokens + reasoning_tokens) * 1000.0 / duration_ms \
    ELSE NULL END";

  let order_clause = match sort_by {
    "totalTokens" => format!("total_tokens {dir}, id DESC"),
    "outputTokens" => format!("(output_tokens + reasoning_tokens) {dir}, id DESC"),
    "cachedTokens" => format!("cached_tokens {dir}, id DESC"),
    "inputTokens" => format!("input_tokens {dir}, id DESC"),
    "duration" if has_v2 => {
      format!("CASE WHEN duration_ms IS NULL OR duration_ms <= 0 THEN 1 ELSE 0 END ASC, duration_ms {dir}, id DESC")
    }
    "ttft" if has_v2 => {
      format!("CASE WHEN ttft_ms IS NULL OR ttft_ms <= 0 THEN 1 ELSE 0 END ASC, ttft_ms {dir}, id DESC")
    }
    "speed" if has_v2 => {
      format!("CASE WHEN ({speed_expr}) IS NULL THEN 1 ELSE 0 END ASC, ({speed_expr}) {dir}, id DESC")
    }
    _ => format!("ts_ms {dir}, id DESC"),
  };

  let timing_cols = if has_v2 {
    "duration_ms, ttft_ms, timing_estimated"
  } else {
    "NULL, NULL, 0"
  };

  let offset = (safe_page - 1) * safe_size;

  if sort_by == "cost" {
    let asc = sort_dir.eq_ignore_ascii_case("asc");
    let cost_sql = format!(
      "SELECT id, model, input_tokens, output_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens FROM requests{where_sql}"
    );
    let mut c_stmt = conn
      .prepare(&cost_sql)
      .map_err(|e| format!("Failed preparing cost sort query: {e}"))?;
    let mut scored: Vec<(i64, Option<f64>)> = c_stmt
      .query_map(params_from_iter(params), |row| {
        let id: i64 = row.get(0)?;
        let model: String = row.get(1)?;
        let inp = i64_to_u64(row.get::<_, i64>(2)?);
        let out = i64_to_u64(row.get::<_, i64>(3)?);
        let cr = i64_to_u64(row.get::<_, i64>(4)?);
        let cw = i64_to_u64(row.get::<_, i64>(5)?);
        let reas = i64_to_u64(row.get::<_, i64>(6)?);
        let cost = estimate_model_cost(&model, inp, out, cr, cw, reas).map(|(_, c)| c.total_usd);
        Ok((id, cost))
      })
      .map_err(|e| format!("Failed evaluating request costs: {e}"))?
      .flatten()
      .collect();

    scored.sort_by(|a, b| match (a.1, b.1) {
      (Some(ca), Some(cb)) => {
        let cmp = if asc {
          ca.total_cmp(&cb)
        } else {
          cb.total_cmp(&ca)
        };
        cmp.then_with(|| b.0.cmp(&a.0))
      }
      (Some(_), None) => std::cmp::Ordering::Less,
      (None, Some(_)) => std::cmp::Ordering::Greater,
      (None, None) => b.0.cmp(&a.0),
    });

    let page_ids: Vec<i64> = scored
      .into_iter()
      .skip(offset as usize)
      .take(safe_size as usize)
      .map(|(id, _)| id)
      .collect();

    if page_ids.is_empty() {
      return Ok(RequestLogsResponse {
        items: Vec::new(),
        total,
        page: safe_page,
        page_size: safe_size,
      });
    }

    let placeholders = vec!["?"; page_ids.len()].join(",");
    let fetch_sql = format!(
      "SELECT id, ts_ms, source, model, project, session_id, input_tokens, output_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens, total_tokens, {timing_cols} FROM requests WHERE id IN ({placeholders})"
    );
    let mut f_stmt = conn
      .prepare(&fetch_sql)
      .map_err(|e| format!("Failed preparing page fetch query: {e}"))?;
    let id_params = page_ids.iter().copied().map(SqlValue::Integer);
    let mut by_id: HashMap<i64, RequestLogItem> = f_stmt
      .query_map(params_from_iter(id_params), |row| map_request_row(row, &tool_names))
      .map_err(|e| format!("Failed fetching cost-sorted requests: {e}"))?
      .flatten()
      .map(|item| (item.id, item))
      .collect();

    let items = page_ids
      .into_iter()
      .filter_map(|id| by_id.remove(&id))
      .collect();
    return Ok(RequestLogsResponse {
      items,
      total,
      page: safe_page,
      page_size: safe_size,
    });
  }

  let mut query_params = params;
  query_params.push(SqlValue::Integer(safe_size as i64));
  query_params.push(SqlValue::Integer(offset as i64));

  let query_sql = format!(
    "SELECT id, ts_ms, source, model, project, session_id, input_tokens, output_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens, total_tokens, {timing_cols} FROM requests{where_sql} ORDER BY {order_clause} LIMIT ? OFFSET ?"
  );

  let mut stmt = conn
    .prepare(&query_sql)
    .map_err(|e| format!("Failed preparing requests query: {e}"))?;
  let rows = stmt
    .query_map(params_from_iter(query_params), |row| {
      map_request_row(row, &tool_names)
    })
    .map_err(|e| format!("Failed querying requests: {e}"))?;

  let items = rows.flatten().collect();
  Ok(RequestLogsResponse {
    items,
    total,
    page: safe_page,
    page_size: safe_size,
  })
}

pub fn query_request_detail(id: i64) -> Result<Option<RequestDetailResponse>, String> {
  query_request_detail_from(&get_analytics_db_path(), id)
}

pub fn query_request_detail_from(
  db_path: &Path,
  id: i64,
) -> Result<Option<RequestDetailResponse>, String> {
  let Some(conn) = open_readonly_db(db_path)? else {
    return Ok(None);
  };
  let meta = load_meta_map(&conn);
  let has_v2 = schema_version_at_least(&meta, 2);
  let tool_names = load_tool_names(&conn);
  let timing_cols = if has_v2 {
    "duration_ms, ttft_ms, timing_estimated"
  } else {
    "NULL, NULL, 0"
  };

  let detail_sql = format!(
    "SELECT id, ts_ms, source, model, project, session_id, input_tokens, output_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens, total_tokens, {timing_cols} FROM requests WHERE id = ?"
  );
  let mut stmt = conn
    .prepare(&detail_sql)
    .map_err(|e| format!("Failed preparing request detail query: {e}"))?;

  let mut rows = stmt
    .query_map([id], |row| map_request_row(row, &tool_names))
    .map_err(|e| format!("Failed querying request detail: {e}"))?;

  let Some(Ok(request)) = rows.next() else {
    return Ok(None);
  };

  let session_summary = if let Some(sid) = &request.session_id {
    let sess_sql = format!(
      "SELECT ts_ms, model, input_tokens, output_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens, total_tokens, {timing_cols} FROM requests WHERE session_id = ? AND source = ?"
    );
    let mut s_stmt = conn
      .prepare(&sess_sql)
      .map_err(|e| format!("Failed preparing session rollup: {e}"))?;
    let mut cnt = 0u64;
    let mut tot = 0u64;
    let mut inp = 0u64;
    let mut out = 0u64;
    let mut cr = 0u64;
    let mut cw = 0u64;
    let mut reas = 0u64;
    let mut first_ms = i64::MAX;
    let mut last_ms = 0i64;
    let mut models_set = BTreeMap::<String, u64>::new();
    let mut speed_acc = SpeedAccumulator::default();
    let mut session_cost_sum = 0.0;
    let mut session_any_priced = false;

    if let Ok(iter) = s_stmt.query_map((sid.as_str(), request.source.as_str()), |row| {
      Ok((
        row.get::<_, i64>(0)?,
        row.get::<_, String>(1)?,
        i64_to_u64(row.get::<_, i64>(2)?),
        i64_to_u64(row.get::<_, i64>(3)?),
        i64_to_u64(row.get::<_, i64>(4)?),
        i64_to_u64(row.get::<_, i64>(5)?),
        i64_to_u64(row.get::<_, i64>(6)?),
        i64_to_u64(row.get::<_, i64>(7)?),
        row.get::<_, Option<i64>>(8)?,
        row.get::<_, Option<i64>>(9)?,
        row.get::<_, i64>(10)? != 0,
      ))
    }) {
      for row in iter.flatten() {
        let (ts, model, r_in, r_out, r_cr, r_cw, r_reas, r_tot, dur, ttft, est) = row;
        cnt += 1;
        inp = inp.saturating_add(r_in);
        out = out.saturating_add(r_out);
        cr = cr.saturating_add(r_cr);
        cw = cw.saturating_add(r_cw);
        reas = reas.saturating_add(r_reas);
        tot = tot.saturating_add(r_tot);
        if ts < first_ms {
          first_ms = ts;
        }
        if ts > last_ms {
          last_ms = ts;
        }
        if let Some((_, c)) = estimate_model_cost(&model, r_in, r_out, r_cr, r_cw, r_reas) {
          session_cost_sum += c.total_usd;
          session_any_priced = true;
        }
        let model_entry = models_set.entry(model).or_insert(0);
        *model_entry = model_entry.saturating_add(r_tot);
        speed_acc.observe(r_out, r_reas, dur, ttft, est);
      }
    }

    if cnt > 0 {
      let mut models: Vec<(String, u64)> = models_set.into_iter().collect();
      models.sort_by(|a, b| b.1.cmp(&a.1));
      let sp = speed_acc.finish();
      Some(RequestSessionSummary {
        session_id: sid.clone(),
        request_count: cnt,
        total_tokens: tot,
        input_tokens: inp,
        output_tokens: out,
        cached_tokens: cr,
        cache_creation_tokens: cw,
        reasoning_tokens: reas,
        first_ts_ms: first_ms,
        last_ts_ms: last_ms,
        models: models.into_iter().map(|(m, _)| m).collect(),
        median_tps: sp.median_tps,
        speed_is_estimated: sp.speed_is_estimated,
        median_ttft_ms: sp.median_ttft_ms,
        ttft_is_estimated: sp.ttft_is_estimated,
        total_duration_ms: sp.total_duration_ms,
        estimated_cost_usd: if session_any_priced {
          Some(session_cost_sum)
        } else {
          None
        },
      })
    } else {
      None
    }
  } else {
    None
  };

  Ok(Some(RequestDetailResponse {
    request,
    session_summary,
  }))
}

pub fn query_sessions(
  filter: &UsageFilter,
  sort_by: &str,
  sort_dir: &str,
  page: u64,
  page_size: u64,
) -> Result<SessionsResponse, String> {
  query_sessions_from(
    &get_analytics_db_path(),
    filter,
    sort_by,
    sort_dir,
    page,
    page_size,
    Local::now(),
  )
}

pub fn query_sessions_from(
  db_path: &Path,
  filter: &UsageFilter,
  sort_by: &str,
  sort_dir: &str,
  page: u64,
  page_size: u64,
  now: DateTime<Local>,
) -> Result<SessionsResponse, String> {
  let safe_page = page.max(1);
  let safe_size = page_size.clamp(10, 100);
  let Some(conn) = open_readonly_db(db_path)? else {
    return Ok(SessionsResponse {
      items: Vec::new(),
      total: 0,
      page: safe_page,
      page_size: safe_size,
    });
  };

  let meta = load_meta_map(&conn);
  let has_v2 = schema_version_at_least(&meta, 2);
  let tool_names = load_tool_names(&conn);
  let (start_ms, end_ms, _) = resolve_time_bounds(filter, now);

  let mut clauses = Vec::new();
  let mut params = Vec::new();
  if let Some(s) = start_ms {
    clauses.push("last_message_ms >= ?".to_string());
    params.push(SqlValue::Integer(s));
  }
  if let Some(e) = end_ms {
    clauses.push("last_message_ms < ?".to_string());
    params.push(SqlValue::Integer(e));
  }
  if let Some(src) = non_empty_str(&filter.source) {
    clauses.push("source = ?".to_string());
    params.push(SqlValue::Text(src.to_string()));
  }
  if let Some(p) = non_empty_str(&filter.project) {
    clauses.push("project = ?".to_string());
    params.push(SqlValue::Text(p.to_string()));
  }
  if let Some(m) = non_empty_str(&filter.model) {
    clauses.push("primary_model = ?".to_string());
    params.push(SqlValue::Text(m.to_string()));
  }
  if let Some(q) = non_empty_str(&filter.search) {
    let pat = format!("%{}%", q.to_lowercase());
    if has_v2 {
      clauses.push(
        "(LOWER(project) LIKE ? OR LOWER(primary_model) LIKE ? OR LOWER(source) LIKE ? OR LOWER(COALESCE(session_id, '')) LIKE ?)".to_string(),
      );
      params.push(SqlValue::Text(pat.clone()));
      params.push(SqlValue::Text(pat.clone()));
      params.push(SqlValue::Text(pat.clone()));
      params.push(SqlValue::Text(pat));
    } else {
      clauses.push(
        "(LOWER(project) LIKE ? OR LOWER(primary_model) LIKE ? OR LOWER(source) LIKE ?)"
          .to_string(),
      );
      params.push(SqlValue::Text(pat.clone()));
      params.push(SqlValue::Text(pat.clone()));
      params.push(SqlValue::Text(pat));
    }
  }

  let where_sql = if clauses.is_empty() {
    String::new()
  } else {
    format!(" WHERE {}", clauses.join(" AND "))
  };

  let count_sql = format!("SELECT COUNT(*) FROM sessions{where_sql}");
  let total = conn
    .query_row(&count_sql, params_from_iter(params.clone()), |row| {
      row.get::<_, i64>(0)
    })
    .map_err(|e| format!("Failed counting sessions: {e}"))? as u64;

  let dir = if sort_dir.eq_ignore_ascii_case("asc") {
    "ASC"
  } else {
    "DESC"
  };
  let order_col = match sort_by {
    "totalTokens" => "total_tokens",
    "messageCount" => "message_count",
    "activeSeconds" => "CASE WHEN active_seconds > 0 THEN active_seconds ELSE duration_seconds END",
    "durationSeconds" => "duration_seconds",
    _ => "last_message_ms",
  };

  let offset = (safe_page - 1) * safe_size;
  let session_id_col = if has_v2 { "session_id" } else { "NULL" };

  let map_session_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<SessionLogItem> {
    let source: String = row.get(1)?;
    let input_tokens = row.get::<_, i64>(11)? as u64;
    let output_tokens = row.get::<_, i64>(12)? as u64;
    let cached_tokens = row.get::<_, i64>(13)? as u64;
    let cache_creation_tokens = row.get::<_, i64>(14)? as u64;
    let reasoning_tokens = row.get::<_, i64>(15)? as u64;
    let total_tokens = row.get::<_, i64>(16)? as u64;
    let primary_model: String = row.get(17)?;
    let usages_json: String = row.get(18)?;
    let model_usages: Vec<SessionModelUsageItem> =
      serde_json::from_str(&usages_json).unwrap_or_default();
    let estimated_cost_usd = estimate_session_cost_usd(
      &primary_model,
      &model_usages,
      input_tokens,
      output_tokens,
      cached_tokens,
      cache_creation_tokens,
      reasoning_tokens,
    );
    Ok(SessionLogItem {
      id: row.get(0)?,
      tool_name: tool_names
        .get(&source)
        .cloned()
        .unwrap_or_else(|| source.clone()),
      source,
      project: row.get(2)?,
      session_hash: row.get(3)?,
      session_id: row.get(4)?,
      first_message_ms: row.get(5)?,
      last_message_ms: row.get(6)?,
      duration_seconds: row.get::<_, i64>(7)? as u64,
      active_seconds: row.get::<_, i64>(8)? as u64,
      message_count: row.get::<_, i64>(9)? as u64,
      user_message_count: row.get::<_, i64>(10)? as u64,
      input_tokens,
      output_tokens,
      cached_tokens,
      cache_creation_tokens,
      reasoning_tokens,
      total_tokens,
      primary_model,
      model_usages,
      cache_hit_rate: compute_hit_rate(input_tokens, cache_creation_tokens, cached_tokens),
      median_tps: None,
      speed_is_estimated: false,
      median_ttft_ms: None,
      ttft_is_estimated: false,
      timed_duration_ms: 0,
      estimated_cost_usd,
    })
  };

  let mut items: Vec<SessionLogItem> = if sort_by == "cost" {
    let asc = sort_dir.eq_ignore_ascii_case("asc");
    let cost_sql = format!(
      "SELECT id, primary_model, model_usages_json, input_tokens, output_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens FROM sessions{where_sql}"
    );
    let mut c_stmt = conn
      .prepare(&cost_sql)
      .map_err(|e| format!("Failed preparing session cost sort query: {e}"))?;
    let mut scored: Vec<(i64, Option<f64>)> = c_stmt
      .query_map(params_from_iter(params), |row| {
        let id: i64 = row.get(0)?;
        let primary: String = row.get(1)?;
        let usages_json: String = row.get(2)?;
        let usages: Vec<SessionModelUsageItem> =
          serde_json::from_str(&usages_json).unwrap_or_default();
        let inp = i64_to_u64(row.get::<_, i64>(3)?);
        let out = i64_to_u64(row.get::<_, i64>(4)?);
        let cr = i64_to_u64(row.get::<_, i64>(5)?);
        let cw = i64_to_u64(row.get::<_, i64>(6)?);
        let reas = i64_to_u64(row.get::<_, i64>(7)?);
        let cost = estimate_session_cost_usd(&primary, &usages, inp, out, cr, cw, reas);
        Ok((id, cost))
      })
      .map_err(|e| format!("Failed evaluating session costs: {e}"))?
      .flatten()
      .collect();

    scored.sort_by(|a, b| match (a.1, b.1) {
      (Some(ca), Some(cb)) => {
        let cmp = if asc {
          ca.total_cmp(&cb)
        } else {
          cb.total_cmp(&ca)
        };
        cmp.then_with(|| b.0.cmp(&a.0))
      }
      (Some(_), None) => std::cmp::Ordering::Less,
      (None, Some(_)) => std::cmp::Ordering::Greater,
      (None, None) => b.0.cmp(&a.0),
    });

    let page_ids: Vec<i64> = scored
      .into_iter()
      .skip(offset as usize)
      .take(safe_size as usize)
      .map(|(id, _)| id)
      .collect();

    if page_ids.is_empty() {
      Vec::new()
    } else {
      let placeholders = vec!["?"; page_ids.len()].join(",");
      let fetch_sql = format!(
        "SELECT id, source, project, session_hash, {session_id_col}, first_message_ms, last_message_ms, duration_seconds, active_seconds, message_count, user_message_count, input_tokens, output_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens, total_tokens, primary_model, model_usages_json FROM sessions WHERE id IN ({placeholders})"
      );
      let mut f_stmt = conn
        .prepare(&fetch_sql)
        .map_err(|e| format!("Failed preparing session page fetch query: {e}"))?;
      let id_params = page_ids.iter().copied().map(SqlValue::Integer);
      let mut by_id: HashMap<i64, SessionLogItem> = f_stmt
        .query_map(params_from_iter(id_params), map_session_row)
        .map_err(|e| format!("Failed fetching cost-sorted sessions: {e}"))?
        .flatten()
        .map(|item| (item.id, item))
        .collect();
      page_ids
        .into_iter()
        .filter_map(|id| by_id.remove(&id))
        .collect()
    }
  } else {
    let mut query_params = params;
    query_params.push(SqlValue::Integer(safe_size as i64));
    query_params.push(SqlValue::Integer(offset as i64));

    let query_sql = format!(
      "SELECT id, source, project, session_hash, {session_id_col}, first_message_ms, last_message_ms, duration_seconds, active_seconds, message_count, user_message_count, input_tokens, output_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens, total_tokens, primary_model, model_usages_json FROM sessions{where_sql} ORDER BY {order_col} {dir}, id DESC LIMIT ? OFFSET ?"
    );

    let mut stmt = conn
      .prepare(&query_sql)
      .map_err(|e| format!("Failed preparing sessions query: {e}"))?;
    let rows = stmt
      .query_map(params_from_iter(query_params), map_session_row)
      .map_err(|e| format!("Failed querying sessions: {e}"))?;
    rows.flatten().collect()
  };

  // Enrich returned page sessions with speed / TTFT / total timed duration from `requests`.
  if has_v2 && !items.is_empty() {
    if let Ok(mut r_stmt) = conn.prepare(
      "SELECT output_tokens, reasoning_tokens, duration_ms, ttft_ms, timing_estimated FROM requests WHERE session_id = ? AND source = ?",
    ) {
      for item in &mut items {
        let Some(sid) = item.session_id.as_deref() else {
          continue;
        };
        let mut acc = SpeedAccumulator::default();
        if let Ok(r_rows) = r_stmt.query_map((sid, item.source.as_str()), |row| {
          Ok((
            row.get::<_, i64>(0)? as u64,
            row.get::<_, i64>(1)? as u64,
            row.get::<_, Option<i64>>(2)?,
            row.get::<_, Option<i64>>(3)?,
            row.get::<_, i64>(4)? != 0,
          ))
        }) {
          for (out, reas, dur, ttft, est) in r_rows.flatten() {
            acc.observe(out, reas, dur, ttft, est);
          }
        }
        let s = acc.finish();
        item.median_tps = s.median_tps;
        item.speed_is_estimated = s.speed_is_estimated;
        item.median_ttft_ms = s.median_ttft_ms;
        item.ttft_is_estimated = s.ttft_is_estimated;
        item.timed_duration_ms = s.total_duration_ms;
      }
    }
  }

  Ok(SessionsResponse {
    items,
    total,
    page: safe_page,
    page_size: safe_size,
  })
}

pub fn query_dimension_stats(
  filter: &UsageFilter,
  dimension: &str,
) -> Result<Vec<DimensionStatRow>, String> {
  query_dimension_stats_from(&get_analytics_db_path(), filter, dimension, Local::now())
}

pub fn query_dimension_stats_from(
  db_path: &Path,
  filter: &UsageFilter,
  dimension: &str,
  now: DateTime<Local>,
) -> Result<Vec<DimensionStatRow>, String> {
  let Some(conn) = open_readonly_db(db_path)? else {
    return Ok(Vec::new());
  };

  let meta = load_meta_map(&conn);
  let has_v2 = schema_version_at_least(&meta, 2);
  let tool_names = load_tool_names(&conn);
  let (start_ms, end_ms, _) = resolve_time_bounds(filter, now);
  let col = match dimension {
    "tool" => "source",
    "project" => "project",
    _ => "model",
  };
  let session_filtered = non_empty_str(&filter.session_id).is_some();

  let (table, ts_col) = if session_filtered {
    ("requests", "ts_ms")
  } else {
    ("buckets", "bucket_start_ms")
  };

  let (where_sql, params) = build_where(ts_col, start_ms, end_ms, filter, true, session_filtered);
  let sql = format!(
    "SELECT {col}, model, SUM(input_tokens), SUM(output_tokens), SUM(cached_tokens), SUM(cache_creation_tokens), SUM(reasoning_tokens), SUM(total_tokens) FROM {table}{where_sql} GROUP BY {col}, model"
  );

  let mut stmt = conn
    .prepare(&sql)
    .map_err(|e| format!("Failed preparing dimension stats query: {e}"))?;
  let grouped_rows: Vec<(String, String, u64, u64, u64, u64, u64, u64)> = stmt
    .query_map(params_from_iter(params), |row| {
      Ok((
        row.get::<_, String>(0)?,
        row.get::<_, String>(1)?,
        row.get::<_, i64>(2)? as u64,
        row.get::<_, i64>(3)? as u64,
        row.get::<_, i64>(4)? as u64,
        row.get::<_, i64>(5)? as u64,
        row.get::<_, i64>(6)? as u64,
        row.get::<_, i64>(7)? as u64,
      ))
    })
    .map_err(|e| format!("Failed querying dimension stats: {e}"))?
    .flatten()
    .collect();

  #[derive(Default)]
  struct DimAgg {
    inp: u64,
    out: u64,
    cr: u64,
    cw: u64,
    reas: u64,
    tot: u64,
    cost_usd: f64,
    has_pricing: bool,
  }

  let mut dim_map: HashMap<String, DimAgg> = HashMap::new();
  for (key, model, inp, out, cr, cw, reas, tot) in grouped_rows {
    let agg = dim_map.entry(key).or_default();
    agg.inp = agg.inp.saturating_add(inp);
    agg.out = agg.out.saturating_add(out);
    agg.cr = agg.cr.saturating_add(cr);
    agg.cw = agg.cw.saturating_add(cw);
    agg.reas = agg.reas.saturating_add(reas);
    agg.tot = agg.tot.saturating_add(tot);
    if let Some((_, c)) = estimate_model_cost(&model, inp, out, cr, cw, reas) {
      agg.cost_usd += c.total_usd;
      agg.has_pricing = true;
    }
  }

  let mut raw_rows: Vec<(String, DimAgg)> = dim_map.into_iter().collect();
  raw_rows.sort_by(|a, b| b.1.tot.cmp(&a.1.tot).then_with(|| a.0.cmp(&b.0)));

  // Request counts & per-dimension speed/TTFT histograms from `requests`.
  let (req_where, req_params) =
    build_where("ts_ms", start_ms, end_ms, filter, true, session_filtered);
  let timing_cols = if has_v2 {
    "output_tokens, reasoning_tokens, duration_ms, ttft_ms, timing_estimated"
  } else {
    "output_tokens, reasoning_tokens, NULL, NULL, 0"
  };
  let req_sql = format!("SELECT {col}, {timing_cols} FROM requests{req_where}");
  let mut req_counts: HashMap<String, u64> = HashMap::new();
  let mut speed_by_key: HashMap<String, SpeedAccumulator> = HashMap::new();
  if let Ok(mut r_stmt) = conn.prepare(&req_sql) {
    if let Ok(rows) = r_stmt.query_map(params_from_iter(req_params), |row| {
      Ok((
        row.get::<_, String>(0)?,
        row.get::<_, i64>(1)? as u64,
        row.get::<_, i64>(2)? as u64,
        row.get::<_, Option<i64>>(3)?,
        row.get::<_, Option<i64>>(4)?,
        row.get::<_, i64>(5)? != 0,
      ))
    }) {
      for (k, out, reas, dur, ttft, est) in rows.flatten() {
        *req_counts.entry(k.clone()).or_insert(0) += 1;
        speed_by_key
          .entry(k)
          .or_default()
          .observe(out, reas, dur, ttft, est);
      }
    }
  }

  // Session counts per key (using `primary_model` for model dimension).
  let sess_col = if col == "model" { "primary_model" } else { col };
  let mut sess_clauses = Vec::new();
  let mut sess_params = Vec::new();
  if let Some(s) = start_ms {
    sess_clauses.push("last_message_ms >= ?".to_string());
    sess_params.push(SqlValue::Integer(s));
  }
  if let Some(e) = end_ms {
    sess_clauses.push("last_message_ms < ?".to_string());
    sess_params.push(SqlValue::Integer(e));
  }
  if let Some(src) = non_empty_str(&filter.source) {
    sess_clauses.push("source = ?".to_string());
    sess_params.push(SqlValue::Text(src.to_string()));
  }
  if let Some(p) = non_empty_str(&filter.project) {
    sess_clauses.push("project = ?".to_string());
    sess_params.push(SqlValue::Text(p.to_string()));
  }
  if let Some(m) = non_empty_str(&filter.model) {
    sess_clauses.push("primary_model = ?".to_string());
    sess_params.push(SqlValue::Text(m.to_string()));
  }
  let sess_where = if sess_clauses.is_empty() {
    String::new()
  } else {
    format!(" WHERE {}", sess_clauses.join(" AND "))
  };
  let sess_sql = format!("SELECT {sess_col}, COUNT(*) FROM sessions{sess_where} GROUP BY {sess_col}");
  let mut sess_counts = HashMap::new();
  if !session_filtered {
    if let Ok(mut s_stmt) = conn.prepare(&sess_sql) {
      if let Ok(rows) = s_stmt.query_map(params_from_iter(sess_params), |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u64))
      }) {
        for (k, v) in rows.flatten() {
          sess_counts.insert(k, v);
        }
      }
    }
  }

  let grand_total: u64 = raw_rows.iter().map(|r| r.1.tot).sum();
  let grand_cost: f64 = raw_rows.iter().map(|r| r.1.cost_usd).sum();
  let rows = raw_rows
    .into_iter()
    .map(|(key, agg)| {
      let requests = req_counts.get(&key).copied().unwrap_or(0);
      let sessions = sess_counts.get(&key).copied().unwrap_or(0);
      let sp = speed_by_key
        .remove(&key)
        .map(SpeedAccumulator::finish)
        .unwrap_or_default();
      let label = if col == "source" {
        tool_names.get(&key).cloned().unwrap_or_else(|| key.clone())
      } else {
        key.clone()
      };
      DimensionStatRow {
        key,
        label,
        requests,
        sessions,
        input_tokens: agg.inp,
        output_tokens: agg.out,
        cached_tokens: agg.cr,
        cache_creation_tokens: agg.cw,
        reasoning_tokens: agg.reas,
        total_tokens: agg.tot,
        cache_hit_rate: compute_hit_rate(agg.inp, agg.cw, agg.cr),
        avg_tokens_per_request: if requests > 0 {
          Some(agg.tot as f64 / requests as f64)
        } else {
          None
        },
        share_pct: if grand_total > 0 {
          (agg.tot as f64 / grand_total as f64) * 100.0
        } else {
          0.0
        },
        median_tps: sp.median_tps,
        speed_is_estimated: sp.speed_is_estimated,
        speed_sample_count: sp.speed_sample_count,
        median_ttft_ms: sp.median_ttft_ms,
        ttft_is_estimated: sp.ttft_is_estimated,
        avg_duration_ms: sp.avg_duration_ms,
        estimated_cost_usd: agg.cost_usd,
        cost_share_pct: if grand_cost > 0.0 {
          (agg.cost_usd / grand_cost) * 100.0
        } else {
          0.0
        },
        has_pricing: agg.has_pricing,
      }
    })
    .collect();

  Ok(rows)
}

pub fn query_tools_status() -> Result<Vec<ToolStatusRow>, String> {
  query_tools_status_from(&get_analytics_db_path())
}

pub fn query_tools_status_from(db_path: &Path) -> Result<Vec<ToolStatusRow>, String> {
  let Some(conn) = open_readonly_db(db_path)? else {
    return Ok(Vec::new());
  };

  let mut cost_by_source: HashMap<String, f64> = HashMap::new();
  if let Ok(mut b_stmt) = conn.prepare(
    "SELECT source, model, SUM(input_tokens), SUM(output_tokens), SUM(cached_tokens), SUM(cache_creation_tokens), SUM(reasoning_tokens) FROM buckets GROUP BY source, model",
  ) {
    if let Ok(b_rows) = b_stmt.query_map([], |row| {
      Ok((
        row.get::<_, String>(0)?,
        row.get::<_, String>(1)?,
        i64_to_u64(row.get::<_, i64>(2)?),
        i64_to_u64(row.get::<_, i64>(3)?),
        i64_to_u64(row.get::<_, i64>(4)?),
        i64_to_u64(row.get::<_, i64>(5)?),
        i64_to_u64(row.get::<_, i64>(6)?),
      ))
    }) {
      for (src, model, inp, out, cr, cw, reas) in b_rows.flatten() {
        if let Some((_, c)) = estimate_model_cost(&model, inp, out, cr, cw, reas) {
          *cost_by_source.entry(src).or_insert(0.0) += c.total_usd;
        }
      }
    }
  }

  let mut stmt = conn
    .prepare(
      "SELECT id, name, detected, buckets, sessions, requests, total_tokens, cached, failed FROM tools ORDER BY total_tokens DESC, detected DESC, name ASC",
    )
    .map_err(|e| format!("Failed preparing tools query: {e}"))?;

  let rows = stmt
    .query_map([], |row| {
      let id: String = row.get(0)?;
      let estimated_cost_usd = cost_by_source.get(&id).copied().unwrap_or(0.0);
      Ok(ToolStatusRow {
        id,
        name: row.get(1)?,
        detected: row.get::<_, i64>(2)? != 0,
        buckets: row.get::<_, i64>(3)? as u64,
        sessions: row.get::<_, i64>(4)? as u64,
        requests: row.get::<_, i64>(5)? as u64,
        total_tokens: row.get::<_, i64>(6)? as u64,
        cached: row.get::<_, i64>(7)? != 0,
        failed: row.get::<_, i64>(8)? != 0,
        estimated_cost_usd,
      })
    })
    .map_err(|e| format!("Failed querying tools: {e}"))?;

  Ok(rows.flatten().collect())
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::fs;
  use std::time::{SystemTime, UNIX_EPOCH};

  fn setup_test_db() -> (std::path::PathBuf, DateTime<Local>) {
    let nanos = SystemTime::now()
      .duration_since(UNIX_EPOCH)
      .unwrap()
      .as_nanos();
    let dir = std::env::temp_dir().join(format!("ta-analytics-test-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("desktop-analytics.sqlite");
    let conn = Connection::open(&db_path).unwrap();

    conn
      .execute_batch(
        r#"
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE tools (id TEXT PRIMARY KEY, name TEXT NOT NULL, detected INTEGER NOT NULL, buckets INTEGER NOT NULL, sessions INTEGER NOT NULL, requests INTEGER NOT NULL, total_tokens INTEGER NOT NULL, cached INTEGER NOT NULL, failed INTEGER NOT NULL);
        CREATE TABLE buckets (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, model TEXT NOT NULL, project TEXT NOT NULL, bucket_start_ms INTEGER NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cached_tokens INTEGER NOT NULL, cache_creation_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL);
        CREATE TABLE requests (id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL, source TEXT NOT NULL, model TEXT NOT NULL, project TEXT NOT NULL, session_id TEXT, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cached_tokens INTEGER NOT NULL, cache_creation_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL, duration_ms INTEGER, ttft_ms INTEGER, timing_estimated INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, project TEXT NOT NULL, session_hash TEXT NOT NULL, session_id TEXT, first_message_ms INTEGER NOT NULL, last_message_ms INTEGER NOT NULL, duration_seconds INTEGER NOT NULL, active_seconds INTEGER NOT NULL, message_count INTEGER NOT NULL, user_message_count INTEGER NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cached_tokens INTEGER NOT NULL, cache_creation_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL, primary_model TEXT NOT NULL, model_usages_json TEXT NOT NULL);
        "#,
      )
      .unwrap();

    let now = Local.with_ymd_and_hms(2026, 12, 5, 16, 0, 0).unwrap();
    let today_10 = Local.with_ymd_and_hms(2026, 12, 5, 10, 0, 0).unwrap().timestamp_millis();
    let two_days_ago = Local.with_ymd_and_hms(2026, 12, 3, 14, 0, 0).unwrap().timestamp_millis();

    conn
      .execute(
        "INSERT INTO meta (key, value) VALUES ('schema_version', '2'), ('today_tokens', '340'), ('generated_at', '2026-12-05T16:00:00+08:00')",
        [],
      )
      .unwrap();
    conn
      .execute(
        "INSERT INTO tools VALUES ('antigravity', 'Antigravity', 1, 2, 1, 2, 740, 1, 0), ('cursor', 'Cursor', 0, 0, 0, 0, 0, 0, 0)",
        [],
      )
      .unwrap();
    conn
      .execute(
        "INSERT INTO buckets (source, model, project, bucket_start_ms, input_tokens, output_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens, total_tokens) VALUES ('antigravity', 'gpt-5.4', 'TokenArena', ?, 100, 200, 30, 10, 0, 340), ('antigravity', 'gpt-5.4', 'Other', ?, 100, 300, 0, 0, 0, 400)",
        [today_10, two_days_ago],
      )
      .unwrap();
    // Row 1: exact native timing (dur=4000ms, ttft=2000ms -> decode=2000ms, out=200 -> 100 tok/s)
    // Row 2: exact native timing (dur=6000ms, ttft=1000ms -> decode=5000ms, out=300 -> 60 tok/s)
    conn
      .execute(
        "INSERT INTO requests (ts_ms, source, model, project, session_id, input_tokens, output_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens, total_tokens, duration_ms, ttft_ms, timing_estimated) VALUES (?, 'antigravity', 'gpt-5.4', 'TokenArena', 'sess-1', 100, 200, 30, 10, 0, 340, 4000, 2000, 0), (?, 'antigravity', 'gpt-5.4', 'Other', 'sess-2', 100, 300, 0, 0, 0, 400, 6000, 1000, 0)",
        [today_10, two_days_ago],
      )
      .unwrap();
    conn
      .execute(
        "INSERT INTO sessions (source, project, session_hash, session_id, first_message_ms, last_message_ms, duration_seconds, active_seconds, message_count, user_message_count, input_tokens, output_tokens, cached_tokens, cache_creation_tokens, reasoning_tokens, total_tokens, primary_model, model_usages_json) VALUES ('antigravity', 'TokenArena', 'h1', 'sess-1', ?, ?, 300, 120, 4, 2, 100, 200, 30, 10, 0, 340, 'gpt-5.4', '[]')",
        [today_10, today_10],
      )
      .unwrap();

    (db_path, now)
  }

  #[test]
  fn evaluates_exact_estimated_and_excluded_speeds() {
    // Exact native: 250 tokens in (4500 - 2000)ms = 100 tok/s
    let exact = eval_request_speed(250, 0, Some(4500), Some(2000), false);
    assert!(!exact.estimated);
    assert_eq!(exact.decode_ms, Some(2500));
    assert!((exact.tps.unwrap() - 100.0).abs() < 1e-6);

    // Held burst excluded: 392 tokens in 250ms after 8200ms TTFT
    let held = eval_request_speed(392, 0, Some(8450), Some(8200), false);
    assert!(held.tps.is_none());
    assert_eq!(held.exclude_reason, Some("held_burst"));

    // Estimated whole-duration fallback: 400 tokens in 4000ms = 100 tok/s
    let est = eval_request_speed(400, 0, Some(4000), None, true);
    assert!(est.estimated);
    assert!((est.tps.unwrap() - 100.0).abs() < 1e-6);

    // Session-log timing with thinking-inclusive TTFT (e.g. Antigravity tool call):
    // 577 tokens, dur=7569ms, ttft=7457ms -> must use whole duration (~76.2 tok/s),
    // NOT 577 / 0.112s = 5152 tok/s.
    let agy_est = eval_request_speed(577, 0, Some(7569), Some(7457), true);
    assert!(agy_est.estimated);
    assert!((agy_est.tps.unwrap() - (577.0 * 1000.0 / 7569.0)).abs() < 1e-6);

    // Too few tokens excluded
    let short = eval_request_speed(30, 0, Some(2000), Some(1000), false);
    assert!(short.tps.is_none());
    assert_eq!(short.exclude_reason, Some("too_few_tokens"));
  }

  #[test]
  fn queries_overview_heatmap_requests_sessions_and_dimensions_with_timing() {
    let (db_path, now) = setup_test_db();
    let filter = UsageFilter {
      preset: "7d".to_string(),
      ..Default::default()
    };

    let overview = query_overview_from(&db_path, &filter, now).unwrap();
    assert!(overview.has_data);
    assert_eq!(overview.summary.total_tokens, 740);
    assert_eq!(overview.summary.request_count, 2);
    assert_eq!(overview.summary.session_count, 1);
    assert_eq!(overview.summary.active_days, 2);
    // Median of [60, 100] = 80 tok/s
    assert!((overview.summary.median_tps.unwrap() - 80.0).abs() < 1e-6);
    assert!(!overview.summary.speed_is_estimated);
    assert_eq!(overview.summary.speed_sample_count, 2);
    // Median of [1000, 2000] = 1500 ms
    assert_eq!(overview.summary.median_ttft_ms, Some(1500));
    assert_eq!(overview.summary.avg_duration_ms, Some(5000));
    assert!(overview.summary.estimated_cost_usd > 0.0);
    assert_eq!(overview.summary.priced_tokens, 740);
    assert!(read_today_cost_usd_from(&db_path, now).unwrap() > 0.0);

    let heatmap = query_heatmap_from(&db_path, &filter, now).unwrap();
    assert_eq!(heatmap.days.len(), 2);
    assert_eq!(heatmap.to, "2026-12-05");
    assert!(heatmap.days.iter().all(|d| d.estimated_cost_usd > 0.0));

    let reqs_by_cost = query_requests_from(&db_path, &filter, "cost", "desc", 1, 10, now).unwrap();
    assert_eq!(reqs_by_cost.items[0].session_id.as_deref(), Some("sess-2"));
    assert!(reqs_by_cost.items[0].estimated_cost_usd.unwrap() > reqs_by_cost.items[1].estimated_cost_usd.unwrap());

    let reqs = query_requests_from(&db_path, &filter, "speed", "desc", 1, 10, now).unwrap();
    assert_eq!(reqs.total, 2);
    assert_eq!(reqs.items[0].session_id.as_deref(), Some("sess-1"));
    assert!((reqs.items[0].tps.unwrap() - 100.0).abs() < 1e-6);
    assert_eq!(reqs.items[0].ttft_ms, Some(2000));
    assert_eq!(reqs.items[0].decode_ms, Some(2000));

    let detail = query_request_detail_from(&db_path, reqs.items[0].id)
      .unwrap()
      .unwrap();
    let sess_summary = detail.session_summary.unwrap();
    assert_eq!(sess_summary.request_count, 1);
    assert_eq!(sess_summary.total_duration_ms, 4000);
    assert!((sess_summary.median_tps.unwrap() - 100.0).abs() < 1e-6);
    assert!(!sess_summary.ttft_is_estimated);

    let sessions = query_sessions_from(&db_path, &filter, "lastMessage", "desc", 1, 10, now).unwrap();
    assert_eq!(sessions.total, 1);
    assert_eq!(sessions.items[0].session_id.as_deref(), Some("sess-1"));
    assert!((sessions.items[0].median_tps.unwrap() - 100.0).abs() < 1e-6);
    assert_eq!(sessions.items[0].median_ttft_ms, Some(2000));

    let models = query_dimension_stats_from(&db_path, &filter, "model", now).unwrap();
    assert_eq!(models.len(), 1);
    assert_eq!(models[0].requests, 2);
    assert!((models[0].median_tps.unwrap() - 80.0).abs() < 1e-6);
    assert_eq!(models[0].median_ttft_ms, Some(1500));

    let tools = query_tools_status_from(&db_path).unwrap();
    assert_eq!(tools.len(), 2);
    assert!(tools[0].detected);

    let _ = fs::remove_dir_all(db_path.parent().unwrap());
  }

  #[tokio::test]
  async fn smoke_real_analytics_db_when_env_set() {
    let Ok(raw_path) = std::env::var("TA_SMOKE_DB_PATH") else {
      return;
    };
    let db_path = std::path::PathBuf::from(raw_path);
    if !db_path.is_file() {
      return;
    }
    if std::env::var("TA_SMOKE_LIVE_PRICING").as_deref() == Ok("1") {
      let status = crate::pricing::refresh_pricing_catalog()
        .await
        .expect("live pricing catalog refresh should succeed");
      assert!(status.model_count > 100);
    }

    let now = Local::now();
    let _ = read_meta_summary_from(&db_path);
    let _ = read_today_cost_usd_from(&db_path, now);

    for preset in ["today", "24h", "7d", "30d", "all"] {
      let filter = UsageFilter {
        preset: preset.to_string(),
        ..Default::default()
      };
      let overview = query_overview_from(&db_path, &filter, now).unwrap();
      assert!(overview.summary.estimated_cost_usd.is_finite());
      for dim in ["model", "tool", "project"] {
        let rows = query_dimension_stats_from(&db_path, &filter, dim, now).unwrap();
        for row in rows {
          assert!(row.estimated_cost_usd.is_finite());
        }
      }
    }

    let all_filter = UsageFilter {
      preset: "all".to_string(),
      ..Default::default()
    };
    let heatmap = query_heatmap_from(&db_path, &all_filter, now).unwrap();
    assert!(!heatmap.days.is_empty());

    let reqs = query_requests_from(&db_path, &all_filter, "cost", "desc", 1, 20, now).unwrap();
    if let Some(first) = reqs.items.first() {
      let _ = query_request_detail_from(&db_path, first.id).unwrap();
    }
    let _ = query_sessions_from(&db_path, &all_filter, "cost", "desc", 1, 20, now).unwrap();
    let _ = query_tools_status_from(&db_path).unwrap();
  }
}
