use crate::config::{
  can_upload, ensure_private_dir, try_load_desktop_settings_from, try_load_shared_config_from,
  try_load_sync_state_from, AppState, ConfigLoadOutcome, DesktopSettings, SyncState,
  WatchedFileKind, DEFAULT_SYNC_INTERVAL_MS,
};
use crate::paths::{
  get_config_dir, get_config_path, get_desktop_config_path, get_state_dir, get_status_path,
};
use crate::tray::refresh_tray;
use crate::worker::{run_scan, run_sync};
use chrono::{DateTime, Local};
use notify::{Event, RecursiveMode, Watcher};
use serde_json::Value;
use std::collections::HashSet;
use std::sync::atomic::Ordering;
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(60);
const SLEEP_DETECT_THRESHOLD: Duration = Duration::from_secs(120);
const WAKE_RECONNECT_DELAY: Duration = Duration::from_secs(20);
const WATCH_DEBOUNCE_MS: u64 = 400;

fn emit_if_open(app: &AppHandle, event: &str) {
  if app.get_webview_window("main").is_some() {
    let _ = app.emit(event, ());
  }
}

pub fn backoff_interval_ms(consecutive_failures: u32, interval_ms: u64) -> u64 {
  if consecutive_failures == 0 {
    return interval_ms;
  }
  let backoff = match consecutive_failures {
    1 => 60_000,
    2 => 5 * 60_000,
    3 => 15 * 60_000,
    _ => 30 * 60_000,
  };
  backoff.min(interval_ms)
}

pub async fn perform_scan(app: &AppHandle) -> Result<Value, String> {
  let state = app.state::<AppState>();
  {
    let mut rt = state.lock_runtime();
    if rt.scan_running {
      return Err("Scan already in progress".to_string());
    }
    rt.scan_running = true;
  }
  refresh_tray(app);
  emit_if_open(app, "state-changed");

  let result = run_scan(Some(app), &state).await;

  {
    let mut rt = state.lock_runtime();
    rt.scan_running = false;
    if let Ok(summary) = &result {
      let today_tokens = summary.get("todayTokens").and_then(|v| v.as_u64());
      let generated_at = summary
        .get("generatedAt")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| Local::now().to_rfc3339());
      rt.today_tokens = today_tokens;
      rt.last_refreshed_at = Some(generated_at);
    }
  }

  refresh_tray(app);
  emit_if_open(app, "state-changed");
  if result.is_ok() {
    emit_if_open(app, "usage-updated");
  }

  result.map_err(|e| e.message)
}

pub async fn perform_sync(app: &AppHandle, rebuild: bool) -> Result<Value, String> {
  let state = app.state::<AppState>();
  {
    let mut rt = state.lock_runtime();
    if rt.sync_running {
      return Err("Sync already in progress".to_string());
    }
    rt.sync_running = true;
    rt.last_local_attempt_at = Some(Local::now());
  }
  state.mark_self_write(WatchedFileKind::SyncStatus);
  refresh_tray(app);
  emit_if_open(app, "state-changed");

  let result = run_sync(Some(app), &state, rebuild).await;
  let sync_state_outcome = tokio::task::spawn_blocking(|| {
    try_load_sync_state_from(&get_status_path())
  })
  .await
  .unwrap_or(ConfigLoadOutcome::TransientError);

  let notify_msg: Option<(&str, String)> = {
    let mut rt = state.lock_runtime();
    rt.sync_running = false;
    rt.last_local_attempt_at = Some(Local::now());
    match sync_state_outcome {
      ConfigLoadOutcome::Loaded(latest) => rt.sync_state = latest,
      ConfigLoadOutcome::NotFound => rt.sync_state = SyncState::default(),
      ConfigLoadOutcome::TransientError => {}
    }
    match &result {
      Ok(_) => {
        rt.consecutive_failures = 0;
        rt.auth_error_notified = false;
        None
      }
      Err(err) => {
        rt.consecutive_failures = rt.consecutive_failures.saturating_add(1);
        if err.code == "auth_error" {
          if !rt.auth_error_notified {
            rt.auth_error_notified = true;
            Some((
              "TokenArena API Key 失效",
              "自动上报鉴权失败，请在设置中更新有效的 API Key。".to_string(),
            ))
          } else {
            None
          }
        } else if rt.consecutive_failures == 3 {
          Some((
            "TokenArena 同步异常",
            format!("连续 3 次上报失败：{}", err.message),
          ))
        } else {
          None
        }
      }
    }
  };

  state.mark_self_write(WatchedFileKind::SyncStatus);
  refresh_tray(app);
  emit_if_open(app, "state-changed");

  if let Some((title, body)) = notify_msg {
    let _ = app.notification().builder().title(title).body(body).show();
  }

  // If the window is open and sync succeeded, also refresh local usage report so
  // cached totals/tools stay up-to-date.
  if result.is_ok() && app.get_webview_window("main").is_some() {
    let _ = perform_scan(app).await;
  }

  result.map_err(|e| e.message)
}

fn should_auto_sync(state: &AppState, now: DateTime<Local>) -> bool {
  if state.is_quitting.load(Ordering::SeqCst) {
    return false;
  }
  let rt = state.lock_runtime();
  if rt.sync_running || rt.desktop_settings.paused {
    return false;
  }
  if !can_upload(rt.shared_config.as_ref(), &rt.desktop_settings) {
    return false;
  }

  let interval_ms = rt
    .shared_config
    .as_ref()
    .and_then(|c| c.sync_interval)
    .filter(|v| *v >= 60_000)
    .unwrap_or(DEFAULT_SYNC_INTERVAL_MS);

  let required_wait_ms = backoff_interval_ms(rt.consecutive_failures, interval_ms);

  // Use the latest timestamp across all recorded attempts/failures/successes so failed runs
  // respect backoff instead of hammering every 60s when `last_success_at` is stale.
  let latest_ts = [
    rt.sync_state
      .last_attempt_at
      .as_deref()
      .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok())
      .map(|dt| dt.with_timezone(&Local)),
    rt.sync_state
      .last_failure_at
      .as_deref()
      .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok())
      .map(|dt| dt.with_timezone(&Local)),
    rt.sync_state
      .last_success_at
      .as_deref()
      .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok())
      .map(|dt| dt.with_timezone(&Local)),
    rt.last_local_attempt_at,
  ]
  .into_iter()
  .flatten()
  .max();

  match latest_ts {
    Some(ts) => {
      let elapsed_ms = now.signed_duration_since(ts).num_milliseconds();
      elapsed_ms < 0 || (elapsed_ms as u64) >= required_wait_ms
    }
    None => true,
  }
}

pub fn start_background_tasks(app: AppHandle) {
  start_heartbeat_scheduler(app.clone());
  start_file_watcher(app);
}

fn start_heartbeat_scheduler(app: AppHandle) {
  tauri::async_runtime::spawn(async move {
    let mut ticker = tokio::time::interval(HEARTBEAT_INTERVAL);
    // Skip immediate first tick so startup scan runs first cleanly.
    ticker.tick().await;

    let mut last_wall = SystemTime::now();

    loop {
      ticker.tick().await;
      let now_wall = SystemTime::now();
      let wall_delta = now_wall.duration_since(last_wall).unwrap_or(HEARTBEAT_INTERVAL);
      last_wall = now_wall;

      if wall_delta > SLEEP_DETECT_THRESHOLD {
        // Sleep/wake transition detected: give Windows network stack 20s to reconnect.
        tokio::time::sleep(WAKE_RECONNECT_DELAY).await;
        last_wall = SystemTime::now();
      }

      let state = app.state::<AppState>();
      if should_auto_sync(&state, Local::now()) {
        let _ = perform_sync(&app, false).await;
      }
    }
  });
}

fn start_file_watcher(app: AppHandle) {
  tauri::async_runtime::spawn(async move {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<WatchedFileKind>();

    let config_dir = get_config_dir();
    let state_dir = get_state_dir();
    let _ = ensure_private_dir(&config_dir);
    let _ = ensure_private_dir(&state_dir);

    let active_config_name = get_config_path()
      .file_name()
      .and_then(|n| n.to_str())
      .unwrap_or("config.json")
      .to_string();
    let active_desktop_name = get_desktop_config_path()
      .file_name()
      .and_then(|n| n.to_str())
      .unwrap_or("desktop.json")
      .to_string();
    let active_status_name = get_status_path()
      .file_name()
      .and_then(|n| n.to_str())
      .unwrap_or("status.json")
      .to_string();

    let mut watcher = match notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
      if let Ok(event) = res {
        for path in &event.paths {
          let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
          };
          if name == active_config_name {
            let _ = tx.send(WatchedFileKind::SharedConfig);
          } else if name == active_desktop_name {
            let _ = tx.send(WatchedFileKind::DesktopSettings);
          } else if name == active_status_name {
            let _ = tx.send(WatchedFileKind::SyncStatus);
          }
        }
      }
    }) {
      Ok(w) => w,
      Err(_) => return,
    };

    let _ = watcher.watch(&config_dir, RecursiveMode::NonRecursive);
    let _ = watcher.watch(&state_dir, RecursiveMode::NonRecursive);

    // Keep watcher alive inside this background task.
    let _watcher_guard = watcher;

    while let Some(first_kind) = rx.recv().await {
      let mut changed = HashSet::new();
      changed.insert(first_kind);

      // 400ms debounce window to coalesce bursty atomic renames.
      tokio::time::sleep(Duration::from_millis(WATCH_DEBOUNCE_MS)).await;
      while let Ok(kind) = rx.try_recv() {
        changed.insert(kind);
      }

      let state = app.state::<AppState>();
      changed.retain(|kind| !state.is_recent_self_write(*kind));
      if changed.is_empty() {
        continue;
      }

      let read_shared = changed.contains(&WatchedFileKind::SharedConfig);
      let read_desktop = changed.contains(&WatchedFileKind::DesktopSettings);
      let read_status = changed.contains(&WatchedFileKind::SyncStatus);

      let Ok((shared_outcome, desktop_outcome, status_outcome)) =
        tokio::task::spawn_blocking(move || {
          let shared = if read_shared {
            Some(try_load_shared_config_from(&get_config_path()))
          } else {
            None
          };
          let desktop = if read_desktop {
            Some(try_load_desktop_settings_from(&get_desktop_config_path()))
          } else {
            None
          };
          let status = if read_status {
            Some(try_load_sync_state_from(&get_status_path()))
          } else {
            None
          };
          (shared, desktop, status)
        })
        .await
      else {
        continue;
      };

      let mut any_updated = false;
      {
        let mut rt = state.lock_runtime();
        if let Some(outcome) = shared_outcome {
          match outcome {
            ConfigLoadOutcome::Loaded(cfg) => {
              let creds_changed = rt
                .shared_config
                .as_ref()
                .map(|prev| prev.api_key != cfg.api_key || prev.api_url != cfg.api_url)
                .unwrap_or(true);
              if creds_changed {
                rt.auth_error_notified = false;
                rt.consecutive_failures = 0;
              }
              rt.shared_config = Some(cfg);
              any_updated = true;
            }
            ConfigLoadOutcome::NotFound => {
              rt.shared_config = None;
              any_updated = true;
            }
            ConfigLoadOutcome::TransientError => {}
          }
        }
        if let Some(outcome) = desktop_outcome {
          match outcome {
            ConfigLoadOutcome::Loaded(ds) => {
              rt.desktop_settings = ds;
              any_updated = true;
            }
            ConfigLoadOutcome::NotFound => {
              rt.desktop_settings = DesktopSettings::default();
              any_updated = true;
            }
            ConfigLoadOutcome::TransientError => {}
          }
        }
        if let Some(outcome) = status_outcome {
          match outcome {
            ConfigLoadOutcome::Loaded(st) => {
              rt.sync_state = st;
              any_updated = true;
            }
            ConfigLoadOutcome::NotFound => {
              rt.sync_state = SyncState::default();
              any_updated = true;
            }
            ConfigLoadOutcome::TransientError => {}
          }
        }
      }

      if any_updated {
        refresh_tray(&app);
        emit_if_open(&app, "state-changed");
      }
    }
  });
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::config::SharedConfig;
  use chrono::Duration as ChronoDuration;

  #[test]
  fn backoff_scales_and_caps_at_configured_interval() {
    assert_eq!(backoff_interval_ms(0, 30 * 60_000), 30 * 60_000);
    assert_eq!(backoff_interval_ms(1, 30 * 60_000), 60_000);
    assert_eq!(backoff_interval_ms(2, 30 * 60_000), 5 * 60_000);
    assert_eq!(backoff_interval_ms(3, 30 * 60_000), 15 * 60_000);
    assert_eq!(backoff_interval_ms(4, 30 * 60_000), 30 * 60_000);
    // Capped at configured 5m interval
    assert_eq!(backoff_interval_ms(3, 5 * 60_000), 5 * 60_000);
  }

  #[test]
  fn should_auto_sync_respects_recent_failure_and_backoff() {
    let state = AppState::new();
    let now = Local::now();
    {
      let mut rt = state.lock_runtime();
      rt.shared_config = Some(SharedConfig {
        api_key: "ta_test_key".to_string(),
        api_url: "https://token.yishiguji.com".to_string(),
        sync_interval: Some(30 * 60_000),
        ..Default::default()
      });
      rt.desktop_settings.upload_enabled = true;
      rt.desktop_settings.paused = false;
      rt.sync_running = false;
      // Stale last_success_at (2 hours ago) + recent failure 2 minutes ago with 2 failures -> wait 5m
      rt.sync_state = SyncState::default();
      rt.sync_state.last_success_at = Some((now - ChronoDuration::hours(2)).to_rfc3339());
      rt.sync_state.last_failure_at = Some((now - ChronoDuration::minutes(2)).to_rfc3339());
      rt.consecutive_failures = 2;
      rt.last_local_attempt_at = None;
    }

    assert!(!should_auto_sync(&state, now));
    assert!(should_auto_sync(&state, now + ChronoDuration::minutes(4)));
  }
}
