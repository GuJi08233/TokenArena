use crate::config::AppState;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};

const MAX_CAPTURED_STDERR_LINES: usize = 40;
const STDERR_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
pub struct WorkerError {
  pub message: String,
  pub code: String,
}

impl std::fmt::Display for WorkerError {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    write!(f, "{}", self.message)
  }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum WorkerNdjsonLine {
  Event {
    event: Value,
  },
  Result {
    ok: bool,
    data: Option<Value>,
    error: Option<String>,
    code: Option<String>,
  },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerVerifyPayload {
  pub api_key: String,
  pub api_url: String,
}

pub enum WorkerExecutable {
  Binary(PathBuf),
  NodeScript { node: PathBuf, script: PathBuf },
}

pub fn resolve_worker_executable() -> Result<WorkerExecutable, WorkerError> {
  let exe_dir = std::env::current_exe()
    .ok()
    .and_then(|p| p.parent().map(Path::to_path_buf));

  if let Some(dir) = &exe_dir {
    #[cfg(windows)]
    let candidates = [
      dir.join("tokenarena-worker.exe"),
      dir.join("tokenarena-worker-x86_64-pc-windows-msvc.exe"),
      dir
        .join("binaries")
        .join("tokenarena-worker-x86_64-pc-windows-msvc.exe"),
    ];
    #[cfg(not(windows))]
    let candidates = [
      dir.join("tokenarena-worker"),
      dir.join("binaries").join("tokenarena-worker"),
    ];

    for candidate in candidates {
      if candidate.is_file() {
        return Ok(WorkerExecutable::Binary(candidate));
      }
    }
  }

  #[cfg(debug_assertions)]
  {
    // Dev fallback relative to desktop/src-tauri when running `cargo test` / `tauri dev`.
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    #[cfg(windows)]
    let dev_binary = manifest_dir
      .join("binaries")
      .join("tokenarena-worker-x86_64-pc-windows-msvc.exe");
    #[cfg(not(windows))]
    let dev_binary = manifest_dir.join("binaries").join("tokenarena-worker");

    if dev_binary.is_file() {
      return Ok(WorkerExecutable::Binary(dev_binary));
    }
  }

  // Future Lite target extension slot: external `worker.mjs` paired with system Node.
  if let Some(dir) = &exe_dir {
    let mjs = dir.join("worker.mjs");
    if mjs.is_file() {
      return Ok(WorkerExecutable::NodeScript {
        node: PathBuf::from("node"),
        script: mjs,
      });
    }
  }

  Err(WorkerError {
    message: "Worker executable not found.".to_string(),
    code: "worker_missing".to_string(),
  })
}

#[cfg(windows)]
mod win_job {
  use std::os::windows::io::RawHandle;
  use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
  use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  };

  /// RAII wrapper around a Windows Job Object configured with
  /// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so dropping the guard (or parent exit)
  /// terminates the child process tree with zero orphans.
  pub struct JobGuard {
    handle: HANDLE,
  }

  unsafe impl Send for JobGuard {}
  unsafe impl Sync for JobGuard {}

  impl JobGuard {
    pub fn attach(raw_process_handle: RawHandle) -> Result<Self, String> {
      unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
          return Err("CreateJobObjectW failed".to_string());
        }

        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

        let ok = SetInformationJobObject(
          job,
          JobObjectExtendedLimitInformation,
          (&raw const info).cast(),
          std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
          CloseHandle(job);
          return Err("SetInformationJobObject failed".to_string());
        }

        let assigned = AssignProcessToJobObject(job, raw_process_handle as HANDLE);
        if assigned == 0 {
          // Process may have already exited before assignment; still return guard.
          CloseHandle(job);
          return Err("AssignProcessToJobObject failed".to_string());
        }

        Ok(Self { handle: job })
      }
    }
  }

  impl Drop for JobGuard {
    fn drop(&mut self) {
      unsafe {
        if !self.handle.is_null() {
          CloseHandle(self.handle);
        }
      }
    }
  }
}

#[cfg(not(windows))]
mod win_job {
  pub struct JobGuard;
  impl JobGuard {
    pub fn new_noop() -> Self {
      Self
    }
  }
}

pub fn parse_ndjson_line(line: &str) -> Result<WorkerNdjsonLine, String> {
  serde_json::from_str::<WorkerNdjsonLine>(line.trim())
    .map_err(|e| format!("Invalid worker JSON line: {e}"))
}

async fn spawn_and_run(
  app: Option<&AppHandle>,
  state: &AppState,
  args: &[&str],
  stdin_json: Option<String>,
  timeout_duration: Duration,
  acquire_lock: bool,
) -> Result<Value, WorkerError> {
  let _guard = if acquire_lock {
    Some(state.worker_lock.lock().await)
  } else {
    None
  };
  let exec = resolve_worker_executable()?;

  let mut cmd = match &exec {
    WorkerExecutable::Binary(bin) => {
      let mut c = Command::new(bin);
      c.args(args);
      c
    }
    WorkerExecutable::NodeScript { node, script } => {
      let mut c = Command::new(node);
      c.arg(script);
      c.args(args);
      c
    }
  };

  cmd
    .stdin(if stdin_json.is_some() {
      Stdio::piped()
    } else {
      Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);

  #[cfg(windows)]
  {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
  }

  let mut child: Child = cmd.spawn().map_err(|e| WorkerError {
    message: format!("Failed to spawn worker: {e}"),
    code: "spawn_failed".to_string(),
  })?;

  #[cfg(windows)]
  let job_guard = child
    .raw_handle()
    .and_then(|raw| win_job::JobGuard::attach(raw).ok());

  #[cfg(not(windows))]
  let job_guard = win_job::JobGuard::new_noop();

  if let Some(payload) = stdin_json {
    if let Some(mut stdin) = child.stdin.take() {
      let _ = stdin.write_all(payload.as_bytes()).await;
      let _ = stdin.shutdown().await;
    }
  }

  let stdout = child.stdout.take().ok_or_else(|| WorkerError {
    message: "Worker stdout unavailable.".to_string(),
    code: "io_error".to_string(),
  })?;
  let stderr = child.stderr.take();

  let app_clone = app.cloned();
  let mut stderr_task = tokio::spawn(async move {
    let mut lines_buf: VecDeque<String> = VecDeque::with_capacity(MAX_CAPTURED_STDERR_LINES);
    if let Some(err_stream) = stderr {
      let mut reader = BufReader::new(err_stream).lines();
      while let Ok(Some(line)) = reader.next_line().await {
        if lines_buf.len() >= MAX_CAPTURED_STDERR_LINES {
          lines_buf.pop_front();
        }
        lines_buf.push_back(line);
      }
    }
    lines_buf
  });

  let read_future = async {
    let mut reader = BufReader::new(stdout).lines();
    let mut final_result: Option<Result<Value, WorkerError>> = None;

    while let Some(line) = reader.next_line().await.map_err(|e| WorkerError {
      message: format!("Failed reading worker output: {e}"),
      code: "io_error".to_string(),
    })? {
      if line.trim().is_empty() {
        continue;
      }
      match parse_ndjson_line(&line) {
        Ok(WorkerNdjsonLine::Event { event }) => {
          if let Some(handle) = &app_clone {
            if handle.get_webview_window("main").is_some() {
              let _ = handle.emit("sync-progress", event);
            }
          }
        }
        Ok(WorkerNdjsonLine::Result {
          ok,
          data,
          error,
          code,
        }) => {
          if ok {
            final_result = Some(Ok(data.unwrap_or(Value::Null)));
          } else {
            final_result = Some(Err(WorkerError {
              message: error.unwrap_or_else(|| "Worker reported failure.".to_string()),
              code: code.unwrap_or_else(|| "error".to_string()),
            }));
          }
        }
        Err(err) => {
          return Err(WorkerError {
            message: err,
            code: "protocol_error".to_string(),
          });
        }
      }
    }

    let status = child.wait().await.map_err(|e| WorkerError {
      message: format!("Failed waiting for worker: {e}"),
      code: "io_error".to_string(),
    })?;

    if let Some(res) = final_result {
      res
    } else if status.success() {
      Err(WorkerError {
        message: "Worker exited without a result payload.".to_string(),
        code: "protocol_error".to_string(),
      })
    } else {
      Err(WorkerError {
        message: format!("Worker exited with status {status}"),
        code: "exit_error".to_string(),
      })
    }
  };

  let outcome = tokio::time::timeout(timeout_duration, read_future).await;
  if outcome.is_err() || matches!(outcome, Ok(Err(_))) {
    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
  }

  // Drop the Job Object guard BEFORE awaiting stderr so any grandchild holding the stderr
  // pipe handle is terminated immediately and cannot deadlock `worker_lock`.
  drop(job_guard);

  match tokio::time::timeout(STDERR_DRAIN_TIMEOUT, &mut stderr_task).await {
    Ok(Ok(err_lines)) => {
      for line in err_lines {
        state.push_stderr(line);
      }
    }
    Ok(Err(_)) => {}
    Err(_) => {
      stderr_task.abort();
    }
  }

  match outcome {
    Ok(res) => res,
    Err(_) => Err(WorkerError {
      message: format!(
        "Worker timed out after {}s.",
        timeout_duration.as_secs()
      ),
      code: "timeout".to_string(),
    }),
  }
}

pub async fn run_scan(app: Option<&AppHandle>, state: &AppState) -> Result<Value, WorkerError> {
  spawn_and_run(app, state, &["scan"], None, Duration::from_secs(120), true).await
}

pub async fn run_sync(
  app: Option<&AppHandle>,
  state: &AppState,
  rebuild: bool,
) -> Result<Value, WorkerError> {
  let args: &[&str] = if rebuild {
    &["sync", "--rebuild"]
  } else {
    &["sync"]
  };
  spawn_and_run(app, state, args, None, Duration::from_secs(300), true).await
}

/// Verifies an API key against remote `/api/usage/settings`. Does not read or write local
/// SQLite / parse-cache state, so it intentionally runs without acquiring `worker_lock`.
pub async fn run_verify(
  state: &AppState,
  api_key: &str,
  api_url: &str,
) -> Result<Value, WorkerError> {
  let payload = serde_json::to_string(&WorkerVerifyPayload {
    api_key: api_key.to_string(),
    api_url: api_url.to_string(),
  })
  .map_err(|e| WorkerError {
    message: format!("Failed to serialize verify payload: {e}"),
    code: "invalid_input".to_string(),
  })?;

  spawn_and_run(
    None,
    state,
    &["verify"],
    Some(payload),
    Duration::from_secs(20),
    false,
  )
  .await
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn parses_worker_ndjson_event_and_result() {
    let ev = parse_ndjson_line(
      r#"{"type":"event","event":{"type":"stage","stage":"scanning"}}"#,
    )
    .unwrap();
    assert!(matches!(ev, WorkerNdjsonLine::Event { .. }));

    let ok = parse_ndjson_line(r#"{"type":"result","ok":true,"data":{"todayTokens":42}}"#)
      .unwrap();
    match ok {
      WorkerNdjsonLine::Result { ok, data, .. } => {
        assert!(ok);
        assert_eq!(data.unwrap()["todayTokens"], 42);
      }
      _ => panic!("expected result"),
    }

    let err = parse_ndjson_line(
      r#"{"type":"result","ok":false,"error":"bad key","code":"auth_error"}"#,
    )
    .unwrap();
    match err {
      WorkerNdjsonLine::Result { ok, code, .. } => {
        assert!(!ok);
        assert_eq!(code.as_deref(), Some("auth_error"));
      }
      _ => panic!("expected result"),
    }
  }

  #[cfg(windows)]
  #[test]
  fn job_object_attaches_to_child_process() {
    let mut cmd = std::process::Command::new("cmd.exe");
    cmd.args(["/c", "echo ok"]);
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000);
    let mut child = cmd.spawn().unwrap();
    use std::os::windows::io::AsRawHandle;
    let guard = win_job::JobGuard::attach(child.as_raw_handle());
    assert!(guard.is_ok());
    let _ = child.wait();
  }
}
