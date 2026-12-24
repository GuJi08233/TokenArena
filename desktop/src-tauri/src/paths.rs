use std::env;
use std::path::PathBuf;

const APP_NAME: &str = "tokenarena";
const DEV_APP_NAME: &str = "tokenarena-dev";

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
    if let (Some(drive), Some(path)) = (env::var_os("HOMEDRIVE"), env::var_os("HOMEPATH")) {
      if !drive.is_empty() && !path.is_empty() {
        let mut combined = drive;
        combined.push(path);
        return PathBuf::from(combined);
      }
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

pub fn is_dev_mode() -> bool {
  env::var("TOKEN_ARENA_DEV").ok().as_deref() == Some("1")
}

fn state_app_dir_name() -> &'static str {
  if is_dev_mode() {
    DEV_APP_NAME
  } else {
    APP_NAME
  }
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

/// Mirrors `cli/src/infrastructure/runtime/paths.ts` (`tokenarena-dev` when `TOKEN_ARENA_DEV=1`).
pub fn get_state_dir() -> PathBuf {
  get_state_home().join(state_app_dir_name())
}

pub fn get_status_path() -> PathBuf {
  get_state_dir().join("status.json")
}

pub fn get_analytics_db_path() -> PathBuf {
  get_state_dir().join("desktop-analytics.sqlite")
}

pub fn get_pricing_cache_path() -> PathBuf {
  get_state_dir().join("pricing-cache.json")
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
      get_analytics_db_path(),
      expected_home
        .join(".local")
        .join("state")
        .join("tokenarena")
        .join("desktop-analytics.sqlite")
    );
  }

  #[test]
  fn respects_xdg_and_dev_mode_overrides() {
    let _lock = ENV_LOCK.lock().unwrap();
    let _env = EnvGuard::set(&[
      ("XDG_CONFIG_HOME", Some("D:\\custom-cfg")),
      ("XDG_STATE_HOME", Some("D:\\custom-state")),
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
        .join("tokenarena-dev")
        .join("status.json")
    );
    assert_eq!(
      get_analytics_db_path(),
      PathBuf::from("D:\\custom-state")
        .join("tokenarena-dev")
        .join("desktop-analytics.sqlite")
    );
  }
}
