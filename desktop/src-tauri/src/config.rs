use crate::paths::{get_config_path, get_desktop_config_path, get_status_path};
use chrono::{DateTime, Local};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use url::{Host, Url};

pub const DEFAULT_API_URL: &str = "https://token.yishiguji.com";
pub const DEFAULT_SYNC_INTERVAL_MS: u64 = 30 * 60_000;
pub const DEFAULT_AUTO_REFRESH_INTERVAL_MS: u64 = 60_000;
const SELF_WRITE_ECHO_WINDOW: Duration = Duration::from_millis(1500);
const MAX_STDERR_LINES: usize = 40;
const ATOMIC_RENAME_MAX_ATTEMPTS: usize = 5;
const ATOMIC_RENAME_RETRY_DELAY: Duration = Duration::from_millis(50);
static ATOMIC_WRITE_SEQ: AtomicU64 = AtomicU64::new(0);

fn default_auto_refresh_interval_ms() -> u64 {
  DEFAULT_AUTO_REFRESH_INTERVAL_MS
}

pub fn default_api_url() -> String {
  std::env::var("TOKEN_ARENA_API_URL")
    .ok()
    .map(|raw| raw.trim().trim_end_matches('/').to_string())
    .filter(|val| !val.is_empty())
    .unwrap_or_else(|| DEFAULT_API_URL.to_string())
}

fn default_true() -> bool {
  true
}

fn default_theme() -> String {
  "system".to_string()
}

fn default_status() -> String {
  "idle".to_string()
}

fn is_local_or_private_ipv4(ip: Ipv4Addr) -> bool {
  let octets = ip.octets();
  ip.is_loopback()
    || ip.is_private()
    || ip.is_link_local()
    || (octets[0] == 100 && (64..=127).contains(&octets[1]))
}

fn is_local_or_private_ipv6(ip: Ipv6Addr) -> bool {
  let segs = ip.segments();
  // IPv4-mapped IPv6 address (::ffff:a.b.c.d)
  if segs[0..5] == [0, 0, 0, 0, 0] && segs[5] == 0xffff {
    let v4 = Ipv4Addr::new(
      (segs[6] >> 8) as u8,
      (segs[6] & 0xff) as u8,
      (segs[7] >> 8) as u8,
      (segs[7] & 0xff) as u8,
    );
    return is_local_or_private_ipv4(v4);
  }
  ip.is_loopback()
    || (segs[0] & 0xfe00) == 0xfc00 // fc00::/7 ULA
    || (segs[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
}

fn is_local_or_private_host(url: &Url) -> bool {
  match url.host() {
    Some(Host::Ipv4(ip)) => is_local_or_private_ipv4(ip),
    Some(Host::Ipv6(ip)) => is_local_or_private_ipv6(ip),
    Some(Host::Domain(domain)) => {
      let host = domain.trim_end_matches('.').to_ascii_lowercase();
      if host.is_empty() {
        return false;
      }
      host == "localhost"
        || host.ends_with(".localhost")
        || !host.contains('.')
        || host.ends_with(".local")
        || host.ends_with(".lan")
        || host.ends_with(".internal")
        || host.ends_with(".home.arpa")
    }
    None => false,
  }
}

/// Validates and normalizes an API base URL mirroring `cli/src/infrastructure/api/url-policy.ts`.
/// - Requires `https://` for public hosts.
/// - Permits `http://` only for loopback or RFC1918 / ULA / link-local / LAN hosts.
/// - Rejects userinfo, query parameters, fragments, and control characters.
/// - Strips trailing slashes.
pub fn validate_api_url(raw: &str) -> Result<String, String> {
  if raw.chars().any(|c| c.is_control()) {
    return Err("API URL must not contain control characters.".to_string());
  }
  let trimmed = raw.trim();
  if trimmed.is_empty() {
    return Err("API URL must not be empty.".to_string());
  }
  let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid API URL: {e}"))?;

  if !parsed.username().is_empty() || parsed.password().is_some() {
    return Err("API URL must not contain credentials (userinfo).".to_string());
  }
  if parsed.query().is_some() || parsed.fragment().is_some() {
    return Err("API URL must not contain query parameters or fragments.".to_string());
  }
  if parsed.host().is_none() {
    return Err("API URL must include a valid host.".to_string());
  }

  match parsed.scheme() {
    "https" => {}
    "http" => {
      if !is_local_or_private_host(&parsed) {
        let host = parsed.host_str().unwrap_or("");
        return Err(format!(
          "Refusing to use plain HTTP for public host \"{host}\". Use https:// instead."
        ));
      }
    }
    other => {
      return Err(format!(
        "Unsupported API URL scheme \"{other}\". Only https:// (or http:// for localhost/LAN) is allowed."
      ));
    }
  }

  Ok(parsed.as_str().trim_end_matches('/').to_string())
}

/// Validates a URL before passing it to the OS browser opener.
pub fn validate_external_url(raw: &str) -> Result<String, String> {
  if raw.chars().any(|c| c.is_control()) {
    return Err("URL must not contain control characters.".to_string());
  }
  let trimmed = raw.trim();
  if trimmed.is_empty() {
    return Err("URL must not be empty.".to_string());
  }
  let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid URL: {e}"))?;
  if !matches!(parsed.scheme(), "http" | "https") {
    return Err("Only http/https URLs are allowed.".to_string());
  }
  if parsed.host().is_none() {
    return Err("URL must include a valid host.".to_string());
  }
  if !parsed.username().is_empty() || parsed.password().is_some() {
    return Err("URL must not contain credentials (userinfo).".to_string());
  }
  Ok(parsed.to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WatchedFileKind {
  SharedConfig,
  DesktopSettings,
  SyncStatus,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfigLoadOutcome<T> {
  Loaded(T),
  NotFound,
  TransientError,
}

#[derive(Debug, Clone)]
pub struct CachedUpdateCheck {
  pub result: crate::updater::UpdateCheckResult,
  pub checked_at: Instant,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedConfig {
  #[serde(default)]
  pub api_key: String,
  #[serde(default = "default_api_url")]
  pub api_url: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub device_id: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub sync_interval: Option<u64>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub log_level: Option<String>,
}

impl Default for SharedConfig {
  fn default() -> Self {
    Self {
      api_key: String::new(),
      api_url: default_api_url(),
      device_id: None,
      sync_interval: Some(DEFAULT_SYNC_INTERVAL_MS),
      log_level: None,
    }
  }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettings {
  #[serde(default)]
  pub upload_enabled: bool,
  #[serde(default)]
  pub auto_start: bool,
  #[serde(default = "default_true")]
  pub start_minimized: bool,
  #[serde(default = "default_true")]
  pub close_to_tray: bool,
  #[serde(default = "default_theme")]
  pub theme: String,
  #[serde(default)]
  pub paused: bool,
  #[serde(default = "default_auto_refresh_interval_ms")]
  pub auto_refresh_interval_ms: u64,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub dismissed_rebuild_hint_at: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub dismissed_update_version: Option<String>,
}

impl Default for DesktopSettings {
  fn default() -> Self {
    Self {
      upload_enabled: false,
      auto_start: false,
      start_minimized: true,
      close_to_tray: true,
      theme: default_theme(),
      paused: false,
      auto_refresh_interval_ms: DEFAULT_AUTO_REFRESH_INTERVAL_MS,
      dismissed_rebuild_hint_at: None,
      dismissed_update_version: None,
    }
  }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncLastResult {
  pub buckets: u64,
  pub sessions: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingRebuildHint {
  #[serde(default)]
  pub removed_buckets: u64,
  #[serde(default)]
  pub removed_sessions: u64,
  pub detected_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncState {
  #[serde(default = "default_status")]
  pub status: String,
  #[serde(default)]
  pub pid: Option<u32>,
  #[serde(default)]
  pub last_attempt_at: Option<String>,
  #[serde(default)]
  pub last_completed_at: Option<String>,
  #[serde(default)]
  pub last_error: Option<String>,
  #[serde(default)]
  pub last_failure_at: Option<String>,
  #[serde(default)]
  pub last_result: Option<SyncLastResult>,
  #[serde(default)]
  pub last_source: Option<String>,
  #[serde(default)]
  pub last_success_at: Option<String>,
  #[serde(default)]
  pub pending_rebuild_hint: Option<PendingRebuildHint>,
}

impl Default for SyncState {
  fn default() -> Self {
    Self {
      status: default_status(),
      pid: None,
      last_attempt_at: None,
      last_completed_at: None,
      last_error: None,
      last_failure_at: None,
      last_result: None,
      last_source: None,
      last_success_at: None,
      pending_rebuild_hint: None,
    }
  }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedConfigView {
  pub has_api_key: bool,
  pub masked_api_key: Option<String>,
  pub api_url: String,
  pub sync_interval_ms: u64,
  pub config_path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapState {
  pub app_version: String,
  pub shared_config: SharedConfigView,
  pub desktop_settings: DesktopSettings,
  pub sync_state: SyncState,
  pub last_refreshed_at: Option<String>,
  pub today_tokens: Option<u64>,
  pub today_cost_usd: Option<f64>,
  pub sync_running: bool,
  pub scan_running: bool,
  pub update_in_progress: bool,
}

pub struct RuntimeCache {
  pub shared_config: Option<SharedConfig>,
  pub desktop_settings: DesktopSettings,
  pub sync_state: SyncState,
  pub last_refreshed_at: Option<String>,
  pub today_tokens: Option<u64>,
  pub today_cost_usd: Option<f64>,
  pub sync_running: bool,
  pub scan_running: bool,
  pub consecutive_failures: u32,
  pub last_local_attempt_at: Option<DateTime<Local>>,
  pub scan_consecutive_failures: u32,
  pub last_local_scan_attempt_at: Option<DateTime<Local>>,
  pub auth_error_notified: bool,
  pub last_self_writes: HashMap<WatchedFileKind, Instant>,
  pub recent_stderr: VecDeque<String>,
}

pub struct AppState {
  pub runtime: Mutex<RuntimeCache>,
  pub is_quitting: AtomicBool,
  pub main_window_ready: AtomicBool,
  pub update_in_progress: AtomicBool,
  pub pending_tray_check_update: AtomicBool,
  pub latest_update_check: Mutex<Option<CachedUpdateCheck>>,
  pub window_create_lock: Mutex<()>,
  pub worker_lock: tokio::sync::Mutex<()>,
}

impl AppState {
  pub fn new() -> Self {
    let shared_config = load_shared_config_from(&get_config_path());
    let desktop_settings = load_desktop_settings_from(&get_desktop_config_path());
    let sync_state = load_sync_state_from(&get_status_path());
    let (today_tokens, last_refreshed_at) = crate::analytics::read_meta_summary();
    let today_cost_usd = if today_tokens.is_some() {
      crate::analytics::read_today_cost_usd()
    } else {
      None
    };
    Self {
      runtime: Mutex::new(RuntimeCache {
        shared_config,
        desktop_settings,
        sync_state,
        last_refreshed_at,
        today_tokens,
        today_cost_usd,
        sync_running: false,
        scan_running: false,
        consecutive_failures: 0,
        last_local_attempt_at: None,
        scan_consecutive_failures: 0,
        last_local_scan_attempt_at: None,
        auth_error_notified: false,
        last_self_writes: HashMap::new(),
        recent_stderr: VecDeque::with_capacity(MAX_STDERR_LINES),
      }),
      is_quitting: AtomicBool::new(false),
      main_window_ready: AtomicBool::new(false),
      update_in_progress: AtomicBool::new(false),
      pending_tray_check_update: AtomicBool::new(false),
      latest_update_check: Mutex::new(None),
      window_create_lock: Mutex::new(()),
      worker_lock: tokio::sync::Mutex::new(()),
    }
  }

  pub fn lock_runtime(&self) -> MutexGuard<'_, RuntimeCache> {
    self.runtime.lock().unwrap_or_else(|e| e.into_inner())
  }

  pub fn mark_self_write(&self, kind: WatchedFileKind) {
    let mut rt = self.lock_runtime();
    rt.last_self_writes.insert(kind, Instant::now());
  }

  pub fn is_recent_self_write(&self, kind: WatchedFileKind) -> bool {
    let rt = self.lock_runtime();
    rt.last_self_writes
      .get(&kind)
      .map(|at| at.elapsed() < SELF_WRITE_ECHO_WINDOW)
      .unwrap_or(false)
  }

  pub fn push_stderr(&self, line: String) {
    if line.trim().is_empty() {
      return;
    }
    let mut rt = self.lock_runtime();
    if rt.recent_stderr.len() >= MAX_STDERR_LINES {
      rt.recent_stderr.pop_front();
    }
    rt.recent_stderr.push_back(line);
  }

  pub fn bootstrap_state(&self, app_version: &str) -> BootstrapState {
    let rt = self.lock_runtime();
    let now = Local::now();
    let today_tokens = effective_today_tokens(
      rt.today_tokens,
      rt.last_refreshed_at.as_deref(),
      now,
    );
    let today_cost_usd = if today_tokens.is_some() {
      rt.today_cost_usd
    } else {
      None
    };
    BootstrapState {
      app_version: app_version.to_string(),
      shared_config: build_shared_config_view(rt.shared_config.as_ref()),
      desktop_settings: rt.desktop_settings.clone(),
      sync_state: rt.sync_state.clone(),
      last_refreshed_at: rt.last_refreshed_at.clone(),
      today_tokens,
      today_cost_usd,
      sync_running: rt.sync_running,
      scan_running: rt.scan_running,
      update_in_progress: self.update_in_progress.load(Ordering::SeqCst),
    }
  }
}

pub fn mask_api_key(key: &str) -> String {
  let trimmed = key.trim();
  if trimmed.is_empty() {
    return String::new();
  }
  let chars: Vec<char> = trimmed.chars().collect();
  if chars.len() <= 10 {
    return "ta_••••".to_string();
  }
  let prefix: String = chars.iter().take(6).collect();
  let suffix: String = chars.iter().skip(chars.len() - 4).collect();
  format!("{prefix}••••{suffix}")
}

pub fn build_shared_config_view(config: Option<&SharedConfig>) -> SharedConfigView {
  let raw_key = config.map(|c| c.api_key.trim()).unwrap_or("");
  let has_api_key = !raw_key.is_empty();
  let masked_api_key = if has_api_key {
    Some(mask_api_key(raw_key))
  } else {
    None
  };
  let api_url = config
    .map(|c| c.api_url.trim().to_string())
    .filter(|u| !u.is_empty())
    .unwrap_or_else(default_api_url);
  let sync_interval_ms = config
    .and_then(|c| c.sync_interval)
    .filter(|v| *v >= 60_000)
    .unwrap_or(DEFAULT_SYNC_INTERVAL_MS);

  SharedConfigView {
    has_api_key,
    masked_api_key,
    api_url,
    sync_interval_ms,
    config_path: get_config_path().to_string_lossy().to_string(),
  }
}

pub fn effective_today_tokens(
  today_tokens: Option<u64>,
  last_refreshed_at: Option<&str>,
  now: DateTime<Local>,
) -> Option<u64> {
  let tokens = today_tokens?;
  let Some(raw) = last_refreshed_at else {
    return Some(tokens);
  };
  match DateTime::parse_from_rfc3339(raw) {
    Ok(dt) if dt.with_timezone(&Local).date_naive() == now.date_naive() => Some(tokens),
    Ok(_) => None,
    Err(_) => Some(tokens),
  }
}

pub fn can_upload(shared: Option<&SharedConfig>, desktop: &DesktopSettings) -> bool {
  desktop.upload_enabled
    && shared
      .map(|c| !c.api_key.trim().is_empty())
      .unwrap_or(false)
}

pub fn try_load_shared_config_from(path: &Path) -> ConfigLoadOutcome<SharedConfig> {
  match fs::read_to_string(path) {
    Ok(raw) => match serde_json::from_str::<SharedConfig>(&raw) {
      Ok(mut parsed) => {
        if parsed.api_url.trim().is_empty() {
          parsed.api_url = default_api_url();
        }
        ConfigLoadOutcome::Loaded(parsed)
      }
      Err(_) => ConfigLoadOutcome::TransientError,
    },
    Err(err) if err.kind() == std::io::ErrorKind::NotFound => ConfigLoadOutcome::NotFound,
    Err(_) => ConfigLoadOutcome::TransientError,
  }
}

pub fn try_load_desktop_settings_from(path: &Path) -> ConfigLoadOutcome<DesktopSettings> {
  match fs::read_to_string(path) {
    Ok(raw) => match serde_json::from_str::<DesktopSettings>(&raw) {
      Ok(parsed) => ConfigLoadOutcome::Loaded(parsed),
      Err(_) => ConfigLoadOutcome::TransientError,
    },
    Err(err) if err.kind() == std::io::ErrorKind::NotFound => ConfigLoadOutcome::NotFound,
    Err(_) => ConfigLoadOutcome::TransientError,
  }
}

pub fn try_load_sync_state_from(path: &Path) -> ConfigLoadOutcome<SyncState> {
  match fs::read_to_string(path) {
    Ok(raw) => match serde_json::from_str::<SyncState>(&raw) {
      Ok(parsed) => ConfigLoadOutcome::Loaded(parsed),
      Err(_) => ConfigLoadOutcome::TransientError,
    },
    Err(err) if err.kind() == std::io::ErrorKind::NotFound => ConfigLoadOutcome::NotFound,
    Err(_) => ConfigLoadOutcome::TransientError,
  }
}

pub fn load_shared_config_from(path: &Path) -> Option<SharedConfig> {
  match try_load_shared_config_from(path) {
    ConfigLoadOutcome::Loaded(cfg) => Some(cfg),
    ConfigLoadOutcome::NotFound | ConfigLoadOutcome::TransientError => None,
  }
}

pub fn load_desktop_settings_from(path: &Path) -> DesktopSettings {
  match try_load_desktop_settings_from(path) {
    ConfigLoadOutcome::Loaded(ds) => ds,
    ConfigLoadOutcome::NotFound | ConfigLoadOutcome::TransientError => DesktopSettings::default(),
  }
}

pub fn load_sync_state_from(path: &Path) -> SyncState {
  match try_load_sync_state_from(path) {
    ConfigLoadOutcome::Loaded(st) => st,
    ConfigLoadOutcome::NotFound | ConfigLoadOutcome::TransientError => SyncState::default(),
  }
}

fn is_retryable_rename_err(err: &std::io::Error) -> bool {
  err.kind() == std::io::ErrorKind::PermissionDenied
    || matches!(err.raw_os_error(), Some(5) | Some(32))
}

pub fn ensure_private_dir(dir: &Path) -> Result<(), String> {
  fs::create_dir_all(dir)
    .map_err(|e| format!("Failed to create directory {}: {e}", dir.display()))?;
  #[cfg(unix)]
  {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
  }
  Ok(())
}

pub fn atomic_write_string(path: &Path, content: &str) -> Result<(), String> {
  if let Some(parent) = path.parent() {
    ensure_private_dir(parent)?;
  }
  let nanos = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_nanos())
    .unwrap_or(0);
  let seq = ATOMIC_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
  let file_name = path
    .file_name()
    .and_then(|n| n.to_str())
    .unwrap_or("config.json");
  let tmp_path = path.with_file_name(format!(
    "{file_name}.{}.{nanos}.{seq}.tmp",
    std::process::id()
  ));

  let mut opts = OpenOptions::new();
  opts.write(true).create_new(true);
  #[cfg(unix)]
  {
    use std::os::unix::fs::OpenOptionsExt;
    opts.mode(0o600);
  }

  let mut file = opts
    .open(&tmp_path)
    .map_err(|e| format!("Failed to create temp file {}: {e}", tmp_path.display()))?;

  #[cfg(unix)]
  {
    use std::os::unix::fs::PermissionsExt;
    let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
  }

  if let Err(err) = file
    .write_all(content.as_bytes())
    .and_then(|()| file.sync_all())
  {
    drop(file);
    let _ = fs::remove_file(&tmp_path);
    return Err(format!(
      "Failed to write temp file {}: {err}",
      tmp_path.display()
    ));
  }
  drop(file);

  let mut last_err = None;
  for attempt in 0..ATOMIC_RENAME_MAX_ATTEMPTS {
    match fs::rename(&tmp_path, path) {
      Ok(()) => return Ok(()),
      Err(err) => {
        if attempt + 1 < ATOMIC_RENAME_MAX_ATTEMPTS && is_retryable_rename_err(&err) {
          last_err = Some(err);
          std::thread::sleep(ATOMIC_RENAME_RETRY_DELAY);
        } else {
          let _ = fs::remove_file(&tmp_path);
          return Err(format!(
            "Failed to rename temp file to {}: {err}",
            path.display()
          ));
        }
      }
    }
  }
  let _ = fs::remove_file(&tmp_path);
  let err_msg = last_err
    .map(|e| e.to_string())
    .unwrap_or_else(|| "rename failed after retries".to_string());
  Err(format!(
    "Failed to rename temp file to {}: {err_msg}",
    path.display()
  ))
}

/// Saves `config.json` atomically while preserving any unknown fields written by the CLI.
pub fn save_shared_config_to(
  path: &Path,
  api_key: &str,
  api_url: &str,
  sync_interval_ms: u64,
) -> Result<SharedConfig, String> {
  let candidate_url = if api_url.trim().is_empty() {
    default_api_url()
  } else {
    api_url.trim().to_string()
  };
  let normalized_url = validate_api_url(&candidate_url)?;

  let mut map: Map<String, Value> = fs::read_to_string(path)
    .ok()
    .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    .and_then(|val| val.as_object().cloned())
    .unwrap_or_default();

  map.insert(
    "apiKey".to_string(),
    Value::String(api_key.trim().to_string()),
  );
  map.insert("apiUrl".to_string(), Value::String(normalized_url));
  map.insert(
    "syncInterval".to_string(),
    Value::Number(serde_json::Number::from(sync_interval_ms.max(60_000))),
  );

  let serialized = serde_json::to_string_pretty(&Value::Object(map))
    .map_err(|e| format!("Failed to serialize shared config: {e}"))?;
  atomic_write_string(path, &format!("{serialized}\n"))?;

  load_shared_config_from(path)
    .ok_or_else(|| "Failed to reload saved shared config".to_string())
}

pub fn save_desktop_settings_to(path: &Path, settings: &DesktopSettings) -> Result<(), String> {
  let serialized = serde_json::to_string_pretty(settings)
    .map_err(|e| format!("Failed to serialize desktop settings: {e}"))?;
  atomic_write_string(path, &format!("{serialized}\n"))
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::time::{SystemTime, UNIX_EPOCH};

  fn temp_dir(prefix: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
      .duration_since(UNIX_EPOCH)
      .unwrap()
      .as_nanos();
    let seq = ATOMIC_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("{prefix}-{}-{nanos}-{seq}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir
  }

  #[test]
  fn shared_config_preserves_unknown_cli_fields() {
    let dir = temp_dir("ta-cfg-test");
    let cfg_path = dir.join("config.json");
    fs::write(
      &cfg_path,
      r#"{
  "apiKey": "ta_old",
  "apiUrl": "https://token.yishiguji.com",
  "deviceId": "dev-12345",
  "logLevel": "debug",
  "extraField": true
}"#,
    )
    .unwrap();

    let updated =
      save_shared_config_to(&cfg_path, "ta_new_key", "https://example.com/", 900_000).unwrap();
    assert_eq!(updated.api_key, "ta_new_key");
    assert_eq!(updated.api_url, "https://example.com");
    assert_eq!(updated.device_id.as_deref(), Some("dev-12345"));
    assert_eq!(updated.sync_interval, Some(900_000));

    let raw: Value = serde_json::from_str(&fs::read_to_string(&cfg_path).unwrap()).unwrap();
    assert_eq!(raw.get("extraField").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(raw.get("logLevel").and_then(|v| v.as_str()), Some("debug"));

    let _ = fs::remove_dir_all(dir);
  }

  #[test]
  fn shared_config_view_masks_key_and_omits_plaintext() {
    let cfg = SharedConfig {
      api_key: "ta_secret_1234567890abcd".to_string(),
      api_url: "https://token.yishiguji.com".to_string(),
      ..Default::default()
    };
    let view = build_shared_config_view(Some(&cfg));
    assert!(view.has_api_key);
    assert_eq!(view.masked_api_key.as_deref(), Some("ta_sec••••abcd"));
    let json = serde_json::to_value(&view).unwrap();
    assert!(json.get("apiKey").is_none());
    assert_eq!(json.get("hasApiKey").and_then(|v| v.as_bool()), Some(true));

    let empty_view = build_shared_config_view(None);
    assert!(!empty_view.has_api_key);
    assert_eq!(empty_view.masked_api_key, None);
  }

  #[test]
  fn validate_api_url_enforces_https_and_local_http_policy() {
    assert_eq!(
      validate_api_url("https://token.yishiguji.com/").unwrap(),
      "https://token.yishiguji.com"
    );
    assert_eq!(
      validate_api_url("http://localhost:3000/").unwrap(),
      "http://localhost:3000"
    );
    assert_eq!(
      validate_api_url("http://127.0.0.1:8080").unwrap(),
      "http://127.0.0.1:8080"
    );
    assert_eq!(
      validate_api_url("http://[::1]:3000/").unwrap(),
      "http://[::1]:3000"
    );
    assert!(validate_api_url("http://192.168.1.20:3000").is_ok());
    assert!(validate_api_url("http://10.0.0.5:3000").is_ok());
    assert!(validate_api_url("http://172.16.0.10:3000").is_ok());
    assert!(validate_api_url("http://[fd12::1]:3000").is_ok());
    assert!(validate_api_url("http://tokenarena.local:3000").is_ok());

    assert!(validate_api_url("http://token.yishiguji.com").is_err());
    assert!(validate_api_url("http://8.8.8.8:3000").is_err());
    assert!(validate_api_url("http://[::ffff:8.8.8.8]:3000").is_err());
    assert!(validate_api_url("https://user:pass@token.yishiguji.com").is_err());
    assert!(validate_api_url("https://token.yishiguji.com?foo=bar").is_err());
    assert!(validate_api_url("https://token.yishiguji.com#hash").is_err());
    assert!(validate_api_url("https://token.yishiguji.com\n").is_err());
    assert!(validate_api_url("javascript:alert(1)").is_err());
    assert!(validate_api_url("file:///etc/passwd").is_err());
  }

  #[test]
  fn validate_external_url_rejects_non_http_and_userinfo() {
    assert!(validate_external_url("https://github.com/GuJi08233/TokenArena/releases/latest").is_ok());
    assert!(validate_external_url("http://localhost:3000/leaderboard?tab=all#top").is_ok());
    assert!(validate_external_url("file:///C:/Windows/System32/calc.exe").is_err());
    assert!(validate_external_url("https://github.com@evil.com/").is_err());
    assert!(validate_external_url("https://example.com/\r\n").is_err());
  }

  #[test]
  fn try_load_distinguishes_not_found_and_transient_error() {
    let dir = temp_dir("ta-load-test");
    let missing = dir.join("missing.json");
    assert_eq!(try_load_desktop_settings_from(&missing), ConfigLoadOutcome::NotFound);

    let broken = dir.join("broken.json");
    fs::write(&broken, "{invalid-json").unwrap();
    assert_eq!(
      try_load_desktop_settings_from(&broken),
      ConfigLoadOutcome::TransientError
    );

    let _ = fs::remove_dir_all(dir);
  }

  #[cfg(unix)]
  #[test]
  fn atomic_write_enforces_owner_only_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let dir = temp_dir("ta-perm-test").join("nested");
    let path = dir.join("config.json");
    atomic_write_string(&path, "{\"apiKey\":\"ta_123\"}\n").unwrap();
    let dir_mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
    let file_mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
    assert_eq!(dir_mode, 0o700);
    assert_eq!(file_mode, 0o600);
    let _ = fs::remove_dir_all(dir.parent().unwrap());
  }

  #[test]
  fn desktop_settings_round_trip() {
    let dir = temp_dir("ta-desk-test");
    let path = dir.join("desktop.json");
    let settings = DesktopSettings {
      upload_enabled: true,
      auto_start: true,
      start_minimized: false,
      close_to_tray: true,
      theme: "dark".to_string(),
      paused: true,
      auto_refresh_interval_ms: 30_000,
      dismissed_rebuild_hint_at: Some("2026-12-05T12:00:00.000Z".to_string()),
      dismissed_update_version: Some("0.34.0".to_string()),
    };
    save_desktop_settings_to(&path, &settings).unwrap();
    let loaded = load_desktop_settings_from(&path);
    assert_eq!(loaded, settings);
    let _ = fs::remove_dir_all(dir);
  }

  #[test]
  fn desktop_settings_defaults_missing_dismissed_update_version() {
    let parsed: DesktopSettings = serde_json::from_str(
      r#"{
        "uploadEnabled": false,
        "autoStart": false,
        "startMinimized": true,
        "closeToTray": true,
        "theme": "system",
        "paused": false,
        "autoRefreshIntervalMs": 60000
      }"#,
    )
    .unwrap();
    assert_eq!(parsed.dismissed_update_version, None);
  }

  #[test]
  fn effective_today_tokens_clears_stale_previous_day() {
    use chrono::Duration as ChronoDuration;

    let now = Local::now();
    let same_day = now.to_rfc3339();
    let yesterday = (now - ChronoDuration::days(1)).to_rfc3339();

    assert_eq!(effective_today_tokens(Some(1234), Some(&same_day), now), Some(1234));
    assert_eq!(effective_today_tokens(Some(1234), Some(&yesterday), now), None);
    assert_eq!(effective_today_tokens(None, Some(&same_day), now), None);
    assert_eq!(effective_today_tokens(Some(1234), None, now), Some(1234));
  }
}
