use crate::config::{
  can_upload, default_api_url, effective_today_tokens, save_desktop_settings_to, validate_api_url,
  validate_external_url, AppState, WatchedFileKind, DEFAULT_API_URL,
};
use crate::paths::get_desktop_config_path;
use crate::scheduler::{perform_scan, perform_sync};
use crate::window::{ensure_main_window, spawn_ensure_main_window};
use chrono::{DateTime, Local};
use std::sync::atomic::Ordering;
use tauri::menu::{CheckMenuItemBuilder, Menu, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_opener::OpenerExt;

pub const TRAY_ID: &str = "main-tray";

pub fn format_compact_tokens(tokens: u64) -> String {
  if tokens >= 1_000_000_000 {
    format!("{:.2}B", tokens as f64 / 1_000_000_000.0)
  } else if tokens >= 1_000_000 {
    format!("{:.2}M", tokens as f64 / 1_000_000.0)
  } else if tokens >= 1_000 {
    format!("{:.1}k", tokens as f64 / 1_000.0)
  } else {
    tokens.to_string()
  }
}

fn format_refresh_hhmm(iso: Option<&str>) -> Option<String> {
  let raw = iso?;
  let parsed = DateTime::parse_from_rfc3339(raw).ok()?;
  let local = parsed.with_timezone(&Local);
  Some(local.format("%H:%M").to_string())
}

pub fn format_compact_usd(usd: f64) -> String {
  if !usd.is_finite() || usd <= 0.0 {
    "$0.00".to_string()
  } else if usd < 0.01 {
    "<$0.01".to_string()
  } else if usd < 1000.0 {
    format!("${usd:.2}")
  } else {
    format!("${:.1}k", usd / 1000.0)
  }
}

pub fn format_tray_summary(
  today_tokens: Option<u64>,
  today_cost_usd: Option<f64>,
  last_refreshed_at: Option<&str>,
) -> String {
  let cost_part = match (today_tokens, today_cost_usd) {
    (Some(tokens), Some(cost)) if tokens > 0 && cost > 0.0 => {
      format!(" (≈ {})", format_compact_usd(cost))
    }
    _ => String::new(),
  };
  match (today_tokens, format_refresh_hhmm(last_refreshed_at)) {
    (Some(tokens), Some(hhmm)) => {
      format!(
        "今日消耗：{} tokens{cost_part} · {hhmm}",
        format_compact_tokens(tokens)
      )
    }
    (Some(tokens), None) => format!("今日消耗：{} tokens{cost_part}", format_compact_tokens(tokens)),
    _ => "今日消耗：尚未刷新".to_string(),
  }
}

fn build_tray_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
  let state = app.state::<AppState>();
  let (summary, upload_ready, paused, auto_start, sync_running, scan_running) = {
    let rt = state.lock_runtime();
    let today_tokens = effective_today_tokens(
      rt.today_tokens,
      rt.last_refreshed_at.as_deref(),
      Local::now(),
    );
    let today_cost = if today_tokens.is_some() {
      rt.today_cost_usd
    } else {
      None
    };
    let summary = format_tray_summary(today_tokens, today_cost, rt.last_refreshed_at.as_deref());
    let upload_ready = can_upload(rt.shared_config.as_ref(), &rt.desktop_settings);
    (
      summary,
      upload_ready,
      rt.desktop_settings.paused,
      rt.desktop_settings.auto_start,
      rt.sync_running,
      rt.scan_running,
    )
  };

  let summary_item = MenuItemBuilder::with_id("summary", &summary)
    .enabled(false)
    .build(app)?;
  let open_item = MenuItemBuilder::with_id("open", "打开 TokenArena").build(app)?;

  let sync_label = if upload_ready {
    if sync_running {
      "正在同步..."
    } else {
      "立即同步"
    }
  } else if scan_running {
    "正在刷新..."
  } else {
    "立即刷新"
  };
  let sync_item = MenuItemBuilder::with_id("sync_now", sync_label)
    .enabled(!(sync_running || scan_running))
    .build(app)?;

  let check_update_item = MenuItemBuilder::with_id("check_update", "检查更新").build(app)?;

  let autostart_item = CheckMenuItemBuilder::with_id("toggle_autostart", "开机自启")
    .checked(auto_start)
    .build(app)?;

  let quit_item = MenuItemBuilder::with_id("quit", "退出").build(app)?;

  let mut builder = tauri::menu::MenuBuilder::new(app)
    .item(&summary_item)
    .separator()
    .item(&open_item)
    .item(&sync_item);

  if upload_ready {
    let pause_label = if paused {
      "恢复自动上报"
    } else {
      "暂停自动上报"
    };
    let pause_item = MenuItemBuilder::with_id("toggle_pause", pause_label).build(app)?;
    let leaderboard_item =
      MenuItemBuilder::with_id("open_leaderboard", "查看线上排行榜").build(app)?;
    builder = builder.item(&pause_item).item(&leaderboard_item);
  }

  builder
    .separator()
    .item(&check_update_item)
    .item(&autostart_item)
    .separator()
    .item(&quit_item)
    .build()
}

pub fn refresh_tray(app: &AppHandle) {
  let Some(tray) = app.tray_by_id(TRAY_ID) else {
    return;
  };
  if let Ok(menu) = build_tray_menu(app) {
    let _ = tray.set_menu(Some(menu));
  }

  let state = app.state::<AppState>();
  let tooltip = {
    let rt = state.lock_runtime();
    let today_tokens = effective_today_tokens(
      rt.today_tokens,
      rt.last_refreshed_at.as_deref(),
      Local::now(),
    );
    let today_cost = if today_tokens.is_some() {
      rt.today_cost_usd
    } else {
      None
    };
    let summary = format_tray_summary(today_tokens, today_cost, rt.last_refreshed_at.as_deref());
    let mode = if can_upload(rt.shared_config.as_ref(), &rt.desktop_settings) {
      if rt.desktop_settings.paused {
        "自动上报已暂停"
      } else {
        "自动上报已开启"
      }
    } else {
      "纯本地模式"
    };
    format!("TokenArena ({mode})\n{summary}")
  };
  let _ = tray.set_tooltip(Some(tooltip));
}

pub fn init_tray(app: &AppHandle) -> tauri::Result<()> {
  let menu = build_tray_menu(app)?;
  let icon = app
    .default_window_icon()
    .cloned()
    .ok_or_else(|| tauri::Error::AssetNotFound("default icon".to_string()))?;

  TrayIconBuilder::with_id(TRAY_ID)
    .icon(icon)
    .menu(&menu)
    .tooltip("TokenArena")
    .show_menu_on_left_click(false)
    .on_tray_icon_event(|tray, event| {
      if let TrayIconEvent::Click {
        button: MouseButton::Left,
        button_state: MouseButtonState::Up,
        ..
      } = event
      {
        spawn_ensure_main_window(tray.app_handle().clone());
      }
    })
    .on_menu_event(|app, event| {
      let id = event.id().as_ref();
      match id {
        "open" => {
          spawn_ensure_main_window(app.clone());
        }
        "sync_now" => {
          let app_handle = app.clone();
          tauri::async_runtime::spawn(async move {
            let upload_ready = {
              let state = app_handle.state::<AppState>();
              let rt = state.lock_runtime();
              can_upload(rt.shared_config.as_ref(), &rt.desktop_settings)
            };
            if upload_ready {
              let _ = perform_sync(&app_handle, false).await;
            } else {
              let _ = perform_scan(&app_handle).await;
            }
          });
        }
        "toggle_pause" => {
          let state = app.state::<AppState>();
          let mut next_settings = state.lock_runtime().desktop_settings.clone();
          next_settings.paused = !next_settings.paused;
          state.mark_self_write(WatchedFileKind::DesktopSettings);
          if save_desktop_settings_to(&get_desktop_config_path(), &next_settings).is_ok() {
            state.lock_runtime().desktop_settings = next_settings;
            if app.get_webview_window("main").is_some() {
              let _ = app.emit("state-changed", ());
            }
          }
          refresh_tray(app);
        }
        "toggle_autostart" => {
          let state = app.state::<AppState>();
          let mut next_settings = state.lock_runtime().desktop_settings.clone();
          let next_auto = !next_settings.auto_start;
          next_settings.auto_start = next_auto;
          let autostart_manager = app.autolaunch();
          let ok = if next_auto {
            autostart_manager.enable().is_ok()
          } else {
            autostart_manager.disable().is_ok()
          };
          if ok {
            state.mark_self_write(WatchedFileKind::DesktopSettings);
            if save_desktop_settings_to(&get_desktop_config_path(), &next_settings).is_ok() {
              state.lock_runtime().desktop_settings = next_settings;
              if app.get_webview_window("main").is_some() {
                let _ = app.emit("state-changed", ());
              }
            }
          }
          // Always rebuild tray menu so the checkbox state matches actual OS/settings state on error.
          refresh_tray(app);
        }
        "open_leaderboard" => {
          let state = app.state::<AppState>();
          let raw_url = {
            let rt = state.lock_runtime();
            rt.shared_config
              .as_ref()
              .map(|c| c.api_url.trim().to_string())
              .filter(|u| !u.is_empty())
              .unwrap_or_else(default_api_url)
          };
          let base_url =
            validate_api_url(&raw_url).unwrap_or_else(|_| DEFAULT_API_URL.to_string());
          let target = format!("{base_url}/leaderboard");
          if let Ok(valid_target) = validate_external_url(&target) {
            let _ = app.opener().open_url(valid_target, None::<&str>);
          }
        }
        "check_update" => {
          let app_handle = app.clone();
          tauri::async_runtime::spawn(async move {
            let state = app_handle.state::<AppState>();
            state
              .pending_tray_check_update
              .store(true, Ordering::SeqCst);
            if ensure_main_window(&app_handle).is_ok() {
              if state.main_window_ready.load(Ordering::SeqCst)
                && state
                  .pending_tray_check_update
                  .swap(false, Ordering::SeqCst)
              {
                let _ = app_handle.emit("tray-check-update", ());
              }
            } else {
              state
                .pending_tray_check_update
                .store(false, Ordering::SeqCst);
            }
          });
        }
        "quit" => {
          let state = app.state::<AppState>();
          state.is_quitting.store(true, Ordering::SeqCst);
          app.exit(0);
        }
        _ => {}
      }
    })
    .build(app)?;

  refresh_tray(app);
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn formats_tray_summary_with_timestamp() {
    assert_eq!(format_tray_summary(None, None, None), "今日消耗：尚未刷新");
    let text = format_tray_summary(Some(128_400), None, Some("2026-12-05T14:20:00+08:00"));
    assert!(text.starts_with("今日消耗：128.4k tokens · "));
    let with_cost =
      format_tray_summary(Some(1_284_000), Some(1.426), Some("2026-12-05T14:20:00+08:00"));
    assert!(with_cost.starts_with("今日消耗：1.28M tokens (≈ $1.43) · "));
  }
}
