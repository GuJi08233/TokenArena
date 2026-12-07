use crate::paths::{get_config_path, get_desktop_config_path, get_status_path};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::VecDeque;
use std::fs;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const DEFAULT_API_URL: &str = "https://token.yishiguji.com";
pub const DEFAULT_SYNC_INTERVAL_MS: u64 = 30 * 60_000;
pub const DEFAULT_AUTO_REFRESH_INTERVAL_MS: u64 = 60_000;
const SELF_WRITE_ECHO_WINDOW: Duration = Duration::from_millis(1500);
const MAX_STDERR_LINES: usize = 40;

fn default_auto_refresh_interval_ms() -> u64 {
  DEFAULT_AUTO_REFRESH_INTERVAL_MS
}

fn default_api_url() -> String {
  DEFAULT_API_URL.to_string()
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
  pub api_key: String,
  pub masked_api_key: String,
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
  pub sync_running: bool,
  pub scan_running: bool,
  pub consecutive_failures: u32,
  pub last_self_write_at: Option<Instant>,
  pub recent_stderr: VecDeque<String>,
}

pub struct AppState {
  pub runtime: Mutex<RuntimeCache>,
  pub is_quitting: AtomicBool,
  pub main_window_ready: AtomicBool,
  pub update_in_progress: AtomicBool,
  pub pending_tray_check_update: AtomicBool,
  pub latest_update_check: Mutex<Option<crate::updater::UpdateCheckResult>>,
  pub worker_lock: tokio::sync::Mutex<()>,
}

impl AppState {
  pub fn new() -> Self {
    let shared_config = load_shared_config_from(&get_config_path());
    let desktop_settings = load_desktop_settings_from(&get_desktop_config_path());
    let sync_state = load_sync_state_from(&get_status_path());
    let (today_tokens, last_refreshed_at) = crate::analytics::read_meta_summary();
    Self {
      runtime: Mutex::new(RuntimeCache {
        shared_config,
        desktop_settings,
        sync_state,
        last_refreshed_at,
        today_tokens,
        sync_running: false,
        scan_running: false,
        consecutive_failures: 0,
        last_self_write_at: None,
        recent_stderr: VecDeque::with_capacity(MAX_STDERR_LINES),
      }),
      is_quitting: AtomicBool::new(false),
      main_window_ready: AtomicBool::new(false),
      update_in_progress: AtomicBool::new(false),
      pending_tray_check_update: AtomicBool::new(false),
      latest_update_check: Mutex::new(None),
      worker_lock: tokio::sync::Mutex::new(()),
    }
  }

  pub fn mark_self_write(&self) {
    if let Ok(mut rt) = self.runtime.lock() {
      rt.last_self_write_at = Some(Instant::now());
    }
  }

  pub fn is_recent_self_write(&self) -> bool {
    if let Ok(rt) = self.runtime.lock() {
      if let Some(at) = rt.last_self_write_at {
        return at.elapsed() < SELF_WRITE_ECHO_WINDOW;
      }
    }
    false
  }

  pub fn push_stderr(&self, line: String) {
    if line.trim().is_empty() {
      return;
    }
    if let Ok(mut rt) = self.runtime.lock() {
      if rt.recent_stderr.len() >= MAX_STDERR_LINES {
        rt.recent_stderr.pop_front();
      }
      rt.recent_stderr.push_back(line);
    }
  }

  pub fn bootstrap_state(&self, app_version: &str) -> BootstrapState {
    let rt = self.runtime.lock().unwrap();
    BootstrapState {
      app_version: app_version.to_string(),
      shared_config: build_shared_config_view(rt.shared_config.as_ref()),
      desktop_settings: rt.desktop_settings.clone(),
      sync_state: rt.sync_state.clone(),
      last_refreshed_at: rt.last_refreshed_at.clone(),
      today_tokens: rt.today_tokens,
      sync_running: rt.sync_running,
      scan_running: rt.scan_running,
      update_in_progress: self
        .update_in_progress
        .load(std::sync::atomic::Ordering::SeqCst),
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
  let api_key = config.map(|c| c.api_key.trim().to_string()).unwrap_or_default();
  let has_api_key = !api_key.is_empty();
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
    masked_api_key: mask_api_key(&api_key),
    api_key,
    api_url,
    sync_interval_ms,
    config_path: get_config_path().to_string_lossy().to_string(),
  }
}

pub fn can_upload(shared: Option<&SharedConfig>, desktop: &DesktopSettings) -> bool {
  desktop.upload_enabled
    && shared
      .map(|c| !c.api_key.trim().is_empty())
      .unwrap_or(false)
}

pub fn load_shared_config_from(path: &Path) -> Option<SharedConfig> {
  let raw = fs::read_to_string(path).ok()?;
  let mut parsed = serde_json::from_str::<SharedConfig>(&raw).ok()?;
  if parsed.api_url.trim().is_empty() {
    parsed.api_url = default_api_url();
  }
  Some(parsed)
}

pub fn load_desktop_settings_from(path: &Path) -> DesktopSettings {
  fs::read_to_string(path)
    .ok()
    .and_then(|raw| serde_json::from_str::<DesktopSettings>(&raw).ok())
    .unwrap_or_default()
}

pub fn load_sync_state_from(path: &Path) -> SyncState {
  fs::read_to_string(path)
    .ok()
    .and_then(|raw| serde_json::from_str::<SyncState>(&raw).ok())
    .unwrap_or_default()
}

pub fn atomic_write_string(path: &Path, content: &str) -> Result<(), String> {
  if let Some(parent) = path.parent() {
    fs::create_dir_all(parent)
      .map_err(|e| format!("Failed to create directory {}: {e}", parent.display()))?;
  }
  let nanos = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_nanos())
    .unwrap_or(0);
  let file_name = path
    .file_name()
    .and_then(|n| n.to_str())
    .unwrap_or("config.json");
  let tmp_path = path.with_file_name(format!("{file_name}.{}.{nanos}.tmp", std::process::id()));

  fs::write(&tmp_path, content)
    .map_err(|e| format!("Failed to write temp file {}: {e}", tmp_path.display()))?;

  if let Err(err) = fs::rename(&tmp_path, path) {
    let _ = fs::remove_file(&tmp_path);
    return Err(format!("Failed to rename temp file to {}: {err}", path.display()));
  }
  Ok(())
}

/// Saves `config.json` atomically while preserving any unknown fields written by the CLI.
pub fn save_shared_config_to(
  path: &Path,
  api_key: &str,
  api_url: &str,
  sync_interval_ms: u64,
) -> Result<SharedConfig, String> {
  let mut map: Map<String, Value> = fs::read_to_string(path)
    .ok()
    .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    .and_then(|val| val.as_object().cloned())
    .unwrap_or_default();

  let normalized_url = if api_url.trim().is_empty() {
    default_api_url()
  } else {
    api_url.trim().to_string()
  };

  map.insert("apiKey".to_string(), Value::String(api_key.trim().to_string()));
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
    let dir = std::env::temp_dir().join(format!("{prefix}-{}-{nanos}", std::process::id()));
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
      save_shared_config_to(&cfg_path, "ta_new_key", "https://example.com", 900_000).unwrap();
    assert_eq!(updated.api_key, "ta_new_key");
    assert_eq!(updated.device_id.as_deref(), Some("dev-12345"));
    assert_eq!(updated.sync_interval, Some(900_000));

    let raw: Value = serde_json::from_str(&fs::read_to_string(&cfg_path).unwrap()).unwrap();
    assert_eq!(raw.get("extraField").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(raw.get("logLevel").and_then(|v| v.as_str()), Some("debug"));

    let _ = fs::remove_dir_all(dir);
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
}
