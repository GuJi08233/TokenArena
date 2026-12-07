use crate::config::AppState;
use std::sync::atomic::Ordering;
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

pub fn spawn_ensure_main_window(app: AppHandle) {
  tauri::async_runtime::spawn(async move {
    let _ = ensure_main_window(&app);
  });
}

pub fn ensure_main_window(app: &AppHandle) -> Result<(), String> {
  let state = app.state::<AppState>();
  let _create_guard = state
    .window_create_lock
    .lock()
    .unwrap_or_else(|e| e.into_inner());

  if let Some(window) = app.get_webview_window("main") {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    return Ok(());
  }

  state.main_window_ready.store(false, Ordering::SeqCst);

  let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
    .title("TokenArena")
    .inner_size(940.0, 640.0)
    .min_inner_size(760.0, 520.0)
    .decorations(true)
    .visible(false)
    .center();

  let window = builder
    .build()
    .map_err(|e| format!("Failed to build main window: {e}"))?;

  let app_handle = app.clone();
  window.on_window_event(move |event| match event {
    WindowEvent::Destroyed => {
      let state = app_handle.state::<AppState>();
      state.main_window_ready.store(false, Ordering::SeqCst);
    }
    WindowEvent::CloseRequested { .. } => {
      let state = app_handle.state::<AppState>();
      if state.is_quitting.load(Ordering::SeqCst) {
        return;
      }

      let close_to_tray = state.lock_runtime().desktop_settings.close_to_tray;

      if close_to_tray {
        // Let the window close naturally so WebView2 is destroyed and memory is freed.
        // `RunEvent::ExitRequested` keeps the tray process alive.
        return;
      }

      state.is_quitting.store(true, Ordering::SeqCst);
      app_handle.exit(0);
    }
    _ => {}
  });

  // Safety fallback in case the frontend misses `show_main_window` on startup.
  let fallback_handle = app.clone();
  tauri::async_runtime::spawn(async move {
    tokio::time::sleep(Duration::from_millis(1500)).await;
    if let Some(win) = fallback_handle.get_webview_window("main") {
      if !win.is_visible().unwrap_or(true) {
        let _ = win.show();
        let _ = win.set_focus();
      }
    }
  });

  Ok(())
}
