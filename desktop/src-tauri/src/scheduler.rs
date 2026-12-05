use crate::config::{
  can_upload, load_desktop_settings_from, load_shared_config_from, load_sync_state_from, AppState,
  DEFAULT_SYNC_INTERVAL_MS,
};
use crate::paths::{
  get_config_dir, get_config_path, get_desktop_config_path, get_state_dir, get_status_path,
};
use crate::tray::refresh_tray;
use crate::worker::{run_scan, run_sync};
use chrono::{DateTime, Local};
use notify::{Event, RecursiveMode, Watcher};
use serde_json::Value;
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

pub async fn perform_scan(app: &AppHandle) -> Result<Value, String> {
  let state = app.state::<AppState>();
  {
    let mut rt = state.runtime.lock().unwrap();
    if rt.scan_running {
      return Err("Scan already in progress".to_string());
    }
    rt.scan_running = true;
  }
  refresh_tray(app);
  emit_if_open(app, "state-changed");

  let result = run_scan(Some(app), &state).await;

  {
    let mut rt = state.runtime.lock().unwrap();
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
    let mut rt = state.runtime.lock().unwrap();
    if rt.sync_running {
      return Err("Sync already in progress".to_string());
    }
    rt.sync_running = true;
  }
  state.mark_self_write();
  refresh_tray(app);
  emit_if_open(app, "state-changed");

  let result = run_sync(Some(app), &state, rebuild).await;
  let latest_sync_state = load_sync_state_from(&get_status_path());

  let notify_msg: Option<(&str, String)> = {
    let mut rt = state.runtime.lock().unwrap();
    rt.sync_running = false;
    rt.sync_state = latest_sync_state;
    match &result {
      Ok(_) => {
        rt.consecutive_failures = 0;
        None
      }
      Err(err) => {
        if err.code == "auth_error" {
          rt.consecutive_failures += 1;
          Some((
            "TokenArena API Key 失效",
            "自动上报鉴权失败，请在设置中更新有效的 API Key。".to_string(),
          ))
        } else {
          rt.consecutive_failures += 1;
          if rt.consecutive_failures == 3 {
            Some((
              "TokenArena 同步异常",
              format!("连续 3 次上报失败：{}", err.message),
            ))
          } else {
            None
          }
        }
      }
    }
  };

  state.mark_self_write();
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
  let rt = state.runtime.lock().unwrap();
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

  let last_ts = rt
    .sync_state
    .last_success_at
    .as_deref()
    .or(rt.sync_state.last_attempt_at.as_deref())
    .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok());

  match last_ts {
    Some(ts) => {
      let elapsed_ms = now.signed_duration_since(ts).num_milliseconds();
      elapsed_ms < 0 || (elapsed_ms as u64) >= interval_ms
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
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<()>();

    let config_dir = get_config_dir();
    let state_dir = get_state_dir();
    let _ = std::fs::create_dir_all(&config_dir);
    let _ = std::fs::create_dir_all(&state_dir);

    let mut watcher = match notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
      if let Ok(event) = res {
        let relevant = event.paths.iter().any(|p| {
          let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
          matches!(
            name,
            "config.json"
              | "config.dev.json"
              | "desktop.json"
              | "desktop.dev.json"
              | "status.json"
          )
        });
        if relevant {
          let _ = tx.send(());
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

    while rx.recv().await.is_some() {
      // 400ms debounce window to coalesce bursty atomic renames.
      tokio::time::sleep(Duration::from_millis(WATCH_DEBOUNCE_MS)).await;
      while rx.try_recv().is_ok() {}

      let state = app.state::<AppState>();
      if state.is_recent_self_write() {
        continue;
      }

      let next_shared = load_shared_config_from(&get_config_path());
      let next_desktop = load_desktop_settings_from(&get_desktop_config_path());
      let next_sync = load_sync_state_from(&get_status_path());

      {
        let mut rt = state.runtime.lock().unwrap();
        rt.shared_config = next_shared;
        rt.desktop_settings = next_desktop;
        rt.sync_state = next_sync;
      }

      refresh_tray(&app);
      emit_if_open(&app, "state-changed");
    }
  });
}
