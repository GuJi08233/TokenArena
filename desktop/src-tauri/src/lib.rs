mod analytics;
mod config;
mod paths;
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
  save_desktop_settings_to, save_shared_config_to, AppState, BootstrapState, DesktopSettings,
  DEFAULT_API_URL, DEFAULT_SYNC_INTERVAL_MS,
};
use paths::{get_config_dir, get_config_path, get_desktop_config_path};
use scheduler::{perform_scan, perform_sync, start_background_tasks};
use serde::Deserialize;
use serde_json::Value;
use std::sync::atomic::Ordering;
use tray::{init_tray, refresh_tray};
use updater::{
  check_for_update_impl, download_and_install_update_impl, strip_leading_v, UpdateCheckResult,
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
  api_key: String,
  api_url: String,
  sync_interval_ms: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveDesktopSettingsInput {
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
  api_key: String,
  api_url: Option<String>,
) -> Result<Value, String> {
  let target_url = api_url
    .map(|u| u.trim().to_string())
    .filter(|u| !u.is_empty())
    .unwrap_or_else(|| DEFAULT_API_URL.to_string());
  run_verify(&state, api_key.trim(), &target_url)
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
  let url = if input.api_url.trim().is_empty() {
    DEFAULT_API_URL.to_string()
  } else {
    input.api_url.trim().to_string()
  };

  let saved_shared =
    save_shared_config_to(&get_config_path(), input.api_key.trim(), &url, interval)?;

  let next_desktop = {
    let mut rt = state.runtime.lock().unwrap();
    rt.shared_config = Some(saved_shared);
    rt.desktop_settings.upload_enabled = input.upload_enabled;
    rt.desktop_settings.paused = false;
    rt.desktop_settings.clone()
  };

  state.mark_self_write();
  save_desktop_settings_to(&get_desktop_config_path(), &next_desktop)?;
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
  let current_auto = {
    let rt = state.runtime.lock().unwrap();
    rt.desktop_settings.auto_start
  };

  if current_auto != input.auto_start {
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

  let next_desktop = {
    let mut rt = state.runtime.lock().unwrap();
    let auto_refresh_interval_ms = match input.auto_refresh_interval_ms {
      Some(0) => 0,
      Some(v) => v.max(10_000),
      None => rt.desktop_settings.auto_refresh_interval_ms,
    };
    rt.desktop_settings = DesktopSettings {
      upload_enabled: rt.desktop_settings.upload_enabled,
      auto_start: input.auto_start,
      start_minimized: input.start_minimized,
      close_to_tray: input.close_to_tray,
      theme,
      paused: input.paused,
      auto_refresh_interval_ms,
      dismissed_rebuild_hint_at: rt.desktop_settings.dismissed_rebuild_hint_at.clone(),
      dismissed_update_version: rt.desktop_settings.dismissed_update_version.clone(),
    };
    rt.desktop_settings.clone()
  };

  state.mark_self_write();
  save_desktop_settings_to(&get_desktop_config_path(), &next_desktop)?;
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
  let next_desktop = {
    let mut rt = state.runtime.lock().unwrap();
    rt.desktop_settings.dismissed_rebuild_hint_at = Some(detected_at);
    rt.desktop_settings.clone()
  };
  state.mark_self_write();
  save_desktop_settings_to(&get_desktop_config_path(), &next_desktop)?;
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
  let next_desktop = {
    let mut rt = state.runtime.lock().unwrap();
    rt.desktop_settings.dismissed_update_version = next_val;
    rt.desktop_settings.clone()
  };
  state.mark_self_write();
  save_desktop_settings_to(&get_desktop_config_path(), &next_desktop)?;
  let _ = app.emit("state-changed", ());
  Ok(state.bootstrap_state(&app.package_info().version.to_string()))
}

#[tauri::command]
fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
  let trimmed = url.trim();
  if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
    return Err("Only http/https URLs are allowed.".to_string());
  }
  app
    .opener()
    .open_url(trimmed, None::<&str>)
    .map_err(|e| format!("Failed to open URL: {e}"))
}

#[tauri::command]
fn open_config_dir(app: AppHandle) -> Result<(), String> {
  let dir = get_config_dir();
  let _ = std::fs::create_dir_all(&dir);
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
    ])
    .setup(move |app| {
      let handle = app.handle().clone();

      // Sync autostart toggle state with actual OS registration on startup.
      if let Ok(actual_enabled) = handle.autolaunch().is_enabled() {
        let state = handle.state::<AppState>();
        if let Ok(mut rt) = state.runtime.lock() {
          rt.desktop_settings.auto_start = actual_enabled;
        };
      }

      init_tray(&handle)?;
      start_background_tasks(handle.clone());

      let start_minimized = {
        let state = handle.state::<AppState>();
        let rt = state.runtime.lock().unwrap();
        rt.desktop_settings.start_minimized
      };

      if !(is_autostart_launch && start_minimized) {
        let _ = ensure_main_window(&handle);
      }

      // Warm up today's usage summary and parse cache in the background without blocking UI.
      let scan_handle = handle.clone();
      tauri::async_runtime::spawn(async move {
        let _ = perform_scan(&scan_handle).await;
      });

      Ok(())
    })
    .build(tauri::generate_context!())
    .expect("error while building TokenArena desktop application");

  app.run(|handle, event| {
    if let RunEvent::ExitRequested { api, .. } = event {
      let state = handle.state::<AppState>();
      if !state.is_quitting.load(Ordering::SeqCst) {
        api.prevent_exit();
      }
    }
  });
}
