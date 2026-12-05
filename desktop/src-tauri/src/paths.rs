use std::env;
use std::path::PathBuf;

const APP_NAME: &str = "tokenarena";

fn non_empty_env(key: &str) -> Option<PathBuf> {
  env::var_os(key).and_then(|val| {
    if val.is_empty() {
      None
    } else {
      Some(PathBuf::from(val))
    }
  })
}

pub fn get_home_dir() -> PathBuf {
  #[cfg(windows)]
  {
    if let Some(dir) = non_empty_env("USERPROFILE") {
      return dir;
    }
  }
  if let Some(dir) = non_empty_env("HOME") {
    return dir;
  }
  #[cfg(not(windows))]
  {
    if let Some(dir) = non_empty_env("USERPROFILE") {
      return dir;
    }
  }
  PathBuf::from(".")
}

/// Mirrors `cli/src/infrastructure/xdg.ts` (`XDG_CONFIG_HOME` or `~/.config`).
pub fn get_config_home() -> PathBuf {
  non_empty_env("XDG_CONFIG_HOME").unwrap_or_else(|| get_home_dir().join(".config"))
}

/// Mirrors `cli/src/infrastructure/xdg.ts` (`XDG_STATE_HOME` or `~/.local/state`).
pub fn get_state_home() -> PathBuf {
  non_empty_env("XDG_STATE_HOME").unwrap_or_else(|| {
    get_home_dir()
      .join(".local")
      .join("state")
  })
}

/// Mirrors `cli/src/infrastructure/xdg.ts` (`XDG_RUNTIME_DIR` or `getStateHome()`).
#[allow(dead_code)]
pub fn get_runtime_dir() -> PathBuf {
  non_empty_env("XDG_RUNTIME_DIR").unwrap_or_else(get_state_home)
}

pub fn is_dev_mode() -> bool {
  env::var("TOKEN_ARENA_DEV").ok().as_deref() == Some("1")
}

pub fn get_config_dir() -> PathBuf {
  get_config_home().join(APP_NAME)
}

pub fn get_config_path() -> PathBuf {
  let file_name = if is_dev_mode() {
    "config.dev.json"
  } else {
    "config.json"
  };
  get_config_dir().join(file_name)
}

pub fn get_desktop_config_path() -> PathBuf {
  let file_name = if is_dev_mode() {
    "desktop.dev.json"
  } else {
    "desktop.json"
  };
  get_config_dir().join(file_name)
}

pub fn get_state_dir() -> PathBuf {
  get_state_home().join(APP_NAME)
}

pub fn get_status_path() -> PathBuf {
  get_state_dir().join("status.json")
}

pub fn get_analytics_db_path() -> PathBuf {
  get_state_dir().join("desktop-analytics.sqlite")
}

#[allow(dead_code)]
pub fn get_runtime_dir_path() -> PathBuf {
  get_runtime_dir().join(APP_NAME)
}

#[allow(dead_code)]
pub fn get_sync_lock_path() -> PathBuf {
  get_runtime_dir_path().join("sync.lock")
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::sync::Mutex;

  static ENV_LOCK: Mutex<()> = Mutex::new(());

  struct EnvGuard {
    saved: Vec<(&'static str, Option<std::ffi::OsString>)>,
  }

  impl EnvGuard {
    fn set(pairs: &[(&'static str, Option<&str>)]) -> Self {
      let mut saved = Vec::new();
      for (key, val) in pairs {
        saved.push((*key, env::var_os(key)));
        match val {
          Some(v) => unsafe { env::set_var(key, v) },
          None => unsafe { env::remove_var(key) },
        }
      }
      Self { saved }
    }
  }

  impl Drop for EnvGuard {
    fn drop(&mut self) {
      for (key, val) in self.saved.drain(..) {
        match val {
          Some(v) => unsafe { env::set_var(key, v) },
          None => unsafe { env::remove_var(key) },
        }
      }
    }
  }

  #[test]
  fn defaults_match_cli_dot_config_and_dot_local_state() {
    let _lock = ENV_LOCK.lock().unwrap();
    let _env = EnvGuard::set(&[
      ("USERPROFILE", Some("C:\\Users\\Alice")),
      ("HOME", Some("/home/alice")),
      ("XDG_CONFIG_HOME", None),
      ("XDG_STATE_HOME", None),
      ("XDG_RUNTIME_DIR", None),
      ("TOKEN_ARENA_DEV", None),
    ]);

    #[cfg(windows)]
    let expected_home = PathBuf::from("C:\\Users\\Alice");
    #[cfg(not(windows))]
    let expected_home = PathBuf::from("/home/alice");

    assert_eq!(
      get_config_path(),
      expected_home
        .join(".config")
        .join("tokenarena")
        .join("config.json")
    );
    assert_eq!(
      get_desktop_config_path(),
      expected_home
        .join(".config")
        .join("tokenarena")
        .join("desktop.json")
    );
    assert_eq!(
      get_status_path(),
      expected_home
        .join(".local")
        .join("state")
        .join("tokenarena")
        .join("status.json")
    );
    assert_eq!(
      get_sync_lock_path(),
      expected_home
        .join(".local")
        .join("state")
        .join("tokenarena")
        .join("sync.lock")
    );
  }

  #[test]
  fn respects_xdg_and_dev_mode_overrides() {
    let _lock = ENV_LOCK.lock().unwrap();
    let _env = EnvGuard::set(&[
      ("XDG_CONFIG_HOME", Some("D:\\custom-cfg")),
      ("XDG_STATE_HOME", Some("D:\\custom-state")),
      ("XDG_RUNTIME_DIR", Some("D:\\custom-runtime")),
      ("TOKEN_ARENA_DEV", Some("1")),
    ]);

    assert_eq!(
      get_config_path(),
      PathBuf::from("D:\\custom-cfg")
        .join("tokenarena")
        .join("config.dev.json")
    );
    assert_eq!(
      get_desktop_config_path(),
      PathBuf::from("D:\\custom-cfg")
        .join("tokenarena")
        .join("desktop.dev.json")
    );
    assert_eq!(
      get_status_path(),
      PathBuf::from("D:\\custom-state")
        .join("tokenarena")
        .join("status.json")
    );
    assert_eq!(
      get_sync_lock_path(),
      PathBuf::from("D:\\custom-runtime")
        .join("tokenarena")
        .join("sync.lock")
    );
  }
}
