mod analytics;
mod config;
mod paths;
mod pricing;
mod scheduler;
mod tray;
mod updater;
mod window;
mod worker;

use analytics::{
  DimensionStatRow, RequestDetailResponse, RequestLogsResponse, SessionsResponse, ToolStatusRow,
  UsageFilter, UsageHeatmapResponse, UsageOverviewResponse,
};

use config::{
  default_api_url, ensure_private_dir, save_desktop_settings_to, save_shared_config_to,
  validate_api_url, validate_external_url, AppState, BootstrapState, DesktopSettings,
  WatchedFileKind, DEFAULT_SYNC_INTERVAL_MS,
};
use paths::{get_config_dir, get_config_path, get_desktop_config_path};
use pricing::PricingCatalogStatus;
use scheduler::{perform_scan, perform_sync, start_background_tasks};
use serde::Deserialize;
use serde_json::Value;
use std::sync::atomic::Ordering;
use tray::{init_tray, refresh_tray};
use updater::{
  check_for_update_impl, clean_stale_update_dir, download_and_install_update_impl,
  get_update_staging_dir, strip_leading_v, UpdateCheckResult,
};
use window::{ensure_main_window, spawn_ensure_main_window};
use worker::run_verify;

use tauri::{AppHandle, Emitter, Manager, RunEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_opener::OpenerExt;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveUploadConfigInput {
  upload_enabled: bool,
  #[serde(default)]
  api_key: Option<String>,
  api_url: String,
  sync_interval_ms: u64,
  #[serde(default)]
  clear_api_key: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveDesktopSettingsInput {
  #[serde(default)]
  upload_enabled: Option<bool>,
  auto_start: bool,
  start_minimized: bool,
  close_to_tray: bool,
  theme: String,
  paused: bool,
  #[serde(default)]
  auto_refresh_interval_ms: Option<u64>,
}

#[tauri::command]
fn get_bootstrap_state(app: AppHandle, state: tauri::State<'_, AppState>) -> BootstrapState {
  state.bootstrap_state(&app.package_info().version.to_string())
}

#[tauri::command]
fn show_main_window(app: AppHandle, state: tauri::State<'_, AppState>) {
  if let Some(window) = app.get_webview_window("main") {
    let _ = window.show();
    let _ = window.set_focus();
  }
  state.main_window_ready.store(true, Ordering::SeqCst);
  if state.pending_tray_check_update.swap(false, Ordering::SeqCst) {
    let _ = app.emit("tray-check-update", ());
  }
}

#[tauri::command]
async fn refresh_usage(app: AppHandle) -> Result<Value, String> {
  perform_scan(&app).await
}

#[tauri::command]
async fn trigger_sync(app: AppHandle, rebuild: Option<bool>) -> Result<Value, String> {
  perform_sync(&app, rebuild.unwrap_or(false)).await
}

#[tauri::command]
async fn verify_api_key(
  state: tauri::State<'_, AppState>,
  api_key: Option<String>,
  api_url: Option<String>,
) -> Result<Value, String> {
  let effective_key = match api_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
    Some(key) => key.to_string(),
    None => {
      let rt = state.lock_runtime();
      rt.shared_config
        .as_ref()
        .map(|c| c.api_key.trim().to_string())
        .filter(|k| !k.is_empty())
        .ok_or_else(|| "API Key 不能为空。".to_string())?
    }
  };

  let raw_url = api_url
    .map(|u| u.trim().to_string())
    .filter(|u| !u.is_empty())
    .unwrap_or_else(default_api_url);
  let target_url = validate_api_url(&raw_url)?;

  run_verify(&state, &effective_key, &target_url)
    .await
    .map_err(|e| e.message)
}

#[tauri::command]
fn save_upload_config(
  app: AppHandle,
  state: tauri::State<'_, AppState>,
  input: SaveUploadConfigInput,
) -> Result<BootstrapState, String> {
  let interval = if input.sync_interval_ms >= 60_000 {
    input.sync_interval_ms
  } else {
    DEFAULT_SYNC_INTERVAL_MS
  };
  let raw_url = if input.api_url.trim().is_empty() {
    default_api_url()
  } else {
    input.api_url.trim().to_string()
  };
  let validated_url = validate_api_url(&raw_url)?;

  let (effective_key, mut next_desktop) = {
    let rt = state.lock_runtime();
    let key = match input.api_key.as_deref().map(str::trim) {
      Some(k) if !k.is_empty() => k.to_string(),
      _ if input.clear_api_key => String::new(),
      _ => rt
        .shared_config
        .as_ref()
        .map(|c| c.api_key.trim().to_string())
        .unwrap_or_default(),
    };
    (key, rt.desktop_settings.clone())
  };

  next_desktop.upload_enabled = input.upload_enabled;
  next_desktop.paused = false;

  // Mark self-writes BEFORE disk writes and commit in-memory state ONLY after disk writes succeed.
  state.mark_self_write(WatchedFileKind::SharedConfig);
  let saved_shared =
    save_shared_config_to(&get_config_path(), &effective_key, &validated_url, interval)?;

  state.mark_self_write(WatchedFileKind::DesktopSettings);
  save_desktop_settings_to(&get_desktop_config_path(), &next_desktop)?;

  {
    let mut rt = state.lock_runtime();
    rt.shared_config = Some(saved_shared);
    rt.desktop_settings = next_desktop;
    rt.auth_error_notified = false;
    rt.consecutive_failures = 0;
  }

  refresh_tray(&app);
  let _ = app.emit("state-changed", ());

  Ok(state.bootstrap_state(&app.package_info().version.to_string()))
}

#[tauri::command]
fn save_desktop_settings(
  app: AppHandle,
  state: tauri::State<'_, AppState>,
  input: SaveDesktopSettingsInput,
) -> Result<BootstrapState, String> {
  let current_desktop = state.lock_runtime().desktop_settings.clone();

  if current_desktop.auto_start != input.auto_start {
    let autostart_manager = app.autolaunch();
    if input.auto_start {
      autostart_manager
        .enable()
        .map_err(|e| format!("Failed to enable autostart: {e}"))?;
    } else {
      autostart_manager
        .disable()
        .map_err(|e| format!("Failed to disable autostart: {e}"))?;
    }
  }

  let theme = match input.theme.as_str() {
    "light" | "dark" | "system" => input.theme,
    _ => "system".to_string(),
  };

  let auto_refresh_interval_ms = match input.auto_refresh_interval_ms {
    Some(0) => 0,
    Some(v) => v.max(10_000),
    None => current_desktop.auto_refresh_interval_ms,
  };

  let next_desktop = DesktopSettings {
    upload_enabled: input.upload_enabled.unwrap_or(current_desktop.upload_enabled),
    auto_start: input.auto_start,
    start_minimized: input.start_minimized,
    close_to_tray: input.close_to_tray,
    theme,
    paused: input.paused,
    auto_refresh_interval_ms,
    dismissed_rebuild_hint_at: current_desktop.dismissed_rebuild_hint_at,
    dismissed_update_version: current_desktop.dismissed_update_version,
  };

  state.mark_self_write(WatchedFileKind::DesktopSettings);
  save_desktop_settings_to(&get_desktop_config_path(), &next_desktop)?;

  {
    let mut rt = state.lock_runtime();
    rt.desktop_settings = next_desktop;
  }

  refresh_tray(&app);
  let _ = app.emit("state-changed", ());

  Ok(state.bootstrap_state(&app.package_info().version.to_string()))
}

#[tauri::command]
fn dismiss_rebuild_hint(
  app: AppHandle,
  state: tauri::State<'_, AppState>,
  detected_at: String,
) -> Result<BootstrapState, String> {
  let mut next_desktop = state.lock_runtime().desktop_settings.clone();
  next_desktop.dismissed_rebuild_hint_at = Some(detected_at);

  state.mark_self_write(WatchedFileKind::DesktopSettings);
  save_desktop_settings_to(&get_desktop_config_path(), &next_desktop)?;

  state.lock_runtime().desktop_settings = next_desktop;
  let _ = app.emit("state-changed", ());
  Ok(state.bootstrap_state(&app.package_info().version.to_string()))
}

#[tauri::command]
async fn check_for_update(
  app: AppHandle,
  state: tauri::State<'_, AppState>,
) -> Result<UpdateCheckResult, String> {
  check_for_update_impl(&app, &state).await
}

#[tauri::command]
async fn download_and_install_update(
  app: AppHandle,
  state: tauri::State<'_, AppState>,
  expected_version: Option<String>,
) -> Result<(), String> {
  download_and_install_update_impl(&app, &state, expected_version).await
}

#[tauri::command]
fn dismiss_update_version(
  app: AppHandle,
  state: tauri::State<'_, AppState>,
  version: String,
) -> Result<BootstrapState, String> {
  let normalized = strip_leading_v(&version);
  let next_val = if normalized.is_empty() {
    None
  } else {
    Some(normalized.to_string())
  };
  let mut next_desktop = state.lock_runtime().desktop_settings.clone();
  next_desktop.dismissed_update_version = next_val;

  state.mark_self_write(WatchedFileKind::DesktopSettings);
  save_desktop_settings_to(&get_desktop_config_path(), &next_desktop)?;

  state.lock_runtime().desktop_settings = next_desktop;
  let _ = app.emit("state-changed", ());
  Ok(state.bootstrap_state(&app.package_info().version.to_string()))
}

#[tauri::command]
fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
  let validated = validate_external_url(&url)?;
  app
    .opener()
    .open_url(validated, None::<&str>)
    .map_err(|e| format!("Failed to open URL: {e}"))
}

#[tauri::command]
fn open_config_dir(app: AppHandle) -> Result<(), String> {
  let dir = get_config_dir();
  let _ = ensure_private_dir(&dir);
  app
    .opener()
    .open_path(dir.to_string_lossy().to_string(), None::<&str>)
    .map_err(|e| format!("Failed to open config directory: {e}"))
}

#[tauri::command]
async fn query_usage_overview(filter: UsageFilter) -> Result<UsageOverviewResponse, String> {
  tauri::async_runtime::spawn_blocking(move || analytics::query_overview(&filter))
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn query_usage_heatmap(filter: UsageFilter) -> Result<UsageHeatmapResponse, String> {
  tauri::async_runtime::spawn_blocking(move || analytics::query_heatmap(&filter))
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn query_request_logs(
  filter: UsageFilter,
  sort_by: Option<String>,
  sort_dir: Option<String>,
  page: Option<u64>,
  page_size: Option<u64>,
) -> Result<RequestLogsResponse, String> {
  tauri::async_runtime::spawn_blocking(move || {
    analytics::query_requests(
      &filter,
      sort_by.as_deref().unwrap_or("ts"),
      sort_dir.as_deref().unwrap_or("desc"),
      page.unwrap_or(1),
      page_size.unwrap_or(20),
    )
  })
  .await
  .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn query_request_detail(id: i64) -> Result<Option<RequestDetailResponse>, String> {
  tauri::async_runtime::spawn_blocking(move || analytics::query_request_detail(id))
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn query_sessions(
  filter: UsageFilter,
  sort_by: Option<String>,
  sort_dir: Option<String>,
  page: Option<u64>,
  page_size: Option<u64>,
) -> Result<SessionsResponse, String> {
  tauri::async_runtime::spawn_blocking(move || {
    analytics::query_sessions(
      &filter,
      sort_by.as_deref().unwrap_or("lastMessage"),
      sort_dir.as_deref().unwrap_or("desc"),
      page.unwrap_or(1),
      page_size.unwrap_or(20),
    )
  })
  .await
  .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn query_dimension_stats(
  filter: UsageFilter,
  dimension: String,
) -> Result<Vec<DimensionStatRow>, String> {
  tauri::async_runtime::spawn_blocking(move || {
    analytics::query_dimension_stats(&filter, &dimension)
  })
  .await
  .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
async fn query_tools_status() -> Result<Vec<ToolStatusRow>, String> {
  tauri::async_runtime::spawn_blocking(analytics::query_tools_status)
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

#[tauri::command]
fn get_pricing_status() -> PricingCatalogStatus {
  pricing::get_pricing_status()
}

#[tauri::command]
async fn refresh_pricing_catalog(
  app: AppHandle,
  state: tauri::State<'_, AppState>,
) -> Result<PricingCatalogStatus, String> {
  let status = pricing::refresh_pricing_catalog().await?;
  if let Ok(cost) = tauri::async_runtime::spawn_blocking(analytics::read_today_cost_usd).await {
    state.lock_runtime().today_cost_usd = cost;
  }
  refresh_tray(&app);
  let _ = app.emit("state-changed", ());
  let _ = app.emit("usage-updated", ());
  Ok(status)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  let is_autostart_launch = std::env::args().any(|arg| arg == "--autostart");
  let app_state = AppState::new();

  let app = tauri::Builder::default()
    .manage(app_state)
    .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
      spawn_ensure_main_window(app.clone());
    }))
    .plugin(tauri_plugin_autostart::init(
      MacosLauncher::LaunchAgent,
      Some(vec!["--autostart"]),
    ))
    .plugin(tauri_plugin_notification::init())
    .plugin(tauri_plugin_opener::init())
    .invoke_handler(tauri::generate_handler![
      get_bootstrap_state,
      show_main_window,
      refresh_usage,
      trigger_sync,
      verify_api_key,
      save_upload_config,
      save_desktop_settings,
      dismiss_rebuild_hint,
      check_for_update,
      download_and_install_update,
      dismiss_update_version,
      open_external_url,
      open_config_dir,
      query_usage_overview,
      query_usage_heatmap,
      query_request_logs,
      query_request_detail,
      query_sessions,
      query_dimension_stats,
      query_tools_status,
      get_pricing_status,
      refresh_pricing_catalog,
    ])
    .setup(move |app| {
      let handle = app.handle().clone();

      // Sync autostart toggle state with actual OS registration on startup.
      if let Ok(actual_enabled) = handle.autolaunch().is_enabled() {
        let state = handle.state::<AppState>();
        state.lock_runtime().desktop_settings.auto_start = actual_enabled;
      }

      init_tray(&handle)?;
      start_background_tasks(handle.clone());

      // Clean stale update staging artifacts asynchronously on startup.
      tauri::async_runtime::spawn(async move {
        let _ = tokio::task::spawn_blocking(|| {
          let _ = clean_stale_update_dir(&get_update_staging_dir());
        })
        .await;
      });

      let start_minimized = {
        let state = handle.state::<AppState>();
        let val = state.lock_runtime().desktop_settings.start_minimized;
        val
      };

      if !(is_autostart_launch && start_minimized) {
        let _ = ensure_main_window(&handle);
      }

      // Warm up today's usage summary and parse cache in the background without blocking UI.
      let scan_handle = handle.clone();
      tauri::async_runtime::spawn(async move {
        let _ = perform_scan(&scan_handle).await;
      });

      // Refresh live multi-source model pricing asynchronously when cache is missing or stale.
      let pricing_handle = handle.clone();
      tauri::async_runtime::spawn(async move {
        if pricing::should_refresh_pricing(chrono::Utc::now())
          && pricing::refresh_pricing_catalog().await.is_ok()
        {
          if let Ok(cost) =
            tokio::task::spawn_blocking(analytics::read_today_cost_usd).await
          {
            pricing_handle
              .state::<AppState>()
              .lock_runtime()
              .today_cost_usd = cost;
          }
          refresh_tray(&pricing_handle);
          let _ = pricing_handle.emit("state-changed", ());
          let _ = pricing_handle.emit("usage-updated", ());
        }
      });

      Ok(())
    })
    .build(tauri::generate_context!())
    .expect("error while building TokenArena desktop application");

  app.run(|handle, event| {
    if let RunEvent::ExitRequested { code, api, .. } = event {
      let state = handle.state::<AppState>();
      if code.is_none() && !state.is_quitting.load(Ordering::SeqCst) {
        api.prevent_exit();
      }
    }
  });
}
