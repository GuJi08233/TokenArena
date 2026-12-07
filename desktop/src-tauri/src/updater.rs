use crate::config::{ensure_private_dir, AppState, CachedUpdateCheck};
use crate::paths::get_state_dir;
use futures_util::{Stream, StreamExt};
use reqwest::header::ACCEPT;
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering as CmpOrdering;
use std::fs::OpenOptions;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::AsyncWriteExt;
use url::{Host, Url};

pub const GITHUB_OWNER: &str = "GuJi08233";
pub const GITHUB_REPO: &str = "TokenArena";
pub const LATEST_RELEASE_API_URL: &str =
  "https://api.github.com/repos/GuJi08233/TokenArena/releases/latest";
pub const RELEASES_FALLBACK_URL: &str =
  "https://github.com/GuJi08233/TokenArena/releases/latest";

pub const ALLOWED_UPDATE_HOSTS: &[&str] = &[
  "api.github.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
];

const MAX_REDIRECTS: usize = 8;
const MAX_CHECKSUM_FILE_BYTES: usize = 16 * 1024;
const MAX_INSTALLER_BYTES: u64 = 512 * 1024 * 1024;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);
const EXIT_HANDOFF_DELAY: Duration = Duration::from_millis(150);
const WORKER_EXIT_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);
const UPDATE_CHECK_CACHE_TTL: Duration = Duration::from_secs(15 * 60);
const RENAME_MAX_ATTEMPTS: usize = 5;
const RENAME_RETRY_DELAY: Duration = Duration::from_millis(150);
const UPDATE_DIR_NAME: &str = "updates";
static RUN_STAGING_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
  pub current_version: String,
  pub latest_version: String,
  pub tag_name: String,
  pub has_update: bool,
  pub release_url: String,
  pub published_at: Option<String>,
  pub release_notes: Option<String>,
  pub installer_name: Option<String>,
  pub installer_url: Option<String>,
  pub installer_size: Option<u64>,
  pub checksum_url: Option<String>,
  pub expected_sha256: Option<String>,
  pub can_auto_install: bool,
  pub unavailable_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
  pub phase: String,
  pub downloaded_bytes: u64,
  pub total_bytes: Option<u64>,
  pub percent: Option<u8>,
  pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GitHubRelease {
  pub tag_name: String,
  #[serde(default)]
  pub html_url: String,
  #[serde(default)]
  pub draft: bool,
  #[serde(default)]
  pub prerelease: bool,
  #[serde(default)]
  pub published_at: Option<String>,
  #[serde(default)]
  pub body: Option<String>,
  #[serde(default)]
  pub assets: Vec<GitHubReleaseAsset>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GitHubReleaseAsset {
  pub name: String,
  pub browser_download_url: String,
  #[serde(default)]
  pub size: Option<u64>,
  #[serde(default)]
  pub digest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectedReleaseAssets {
  pub installer_name: String,
  pub installer_url: String,
  pub installer_size: Option<u64>,
  pub installer_digest: Option<String>,
  pub checksum_url: Option<String>,
}

struct UpdateInProgressGuard<'a> {
  flag: &'a AtomicBool,
  armed: bool,
}

impl<'a> UpdateInProgressGuard<'a> {
  fn acquire(flag: &'a AtomicBool) -> Result<Self, String> {
    flag
      .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
      .map_err(|_| "已有更新任务正在进行中，请稍候。".to_string())?;
    Ok(Self { flag, armed: true })
  }

  fn disarm(&mut self) {
    self.armed = false;
  }
}

impl Drop for UpdateInProgressGuard<'_> {
  fn drop(&mut self) {
    if self.armed {
      self.flag.store(false, Ordering::SeqCst);
    }
  }
}

pub fn strip_leading_v(raw: &str) -> &str {
  let trimmed = raw.trim();
  trimmed
    .strip_prefix('v')
    .or_else(|| trimmed.strip_prefix('V'))
    .unwrap_or(trimmed)
}

pub fn parse_semver_tag(tag: &str) -> Result<Version, String> {
  let stripped = strip_leading_v(tag);
  Version::parse(stripped).map_err(|e| format!("无法解析版本号 \"{tag}\"：{e}"))
}

/// Compares `candidate_tag` against `current_version`.
/// Returns `(parsed_candidate, is_newer_stable)`. Prerelease tags never trigger an update.
pub fn is_newer_stable_version(
  current_version: &str,
  candidate_tag: &str,
) -> Result<(Version, bool), String> {
  let current = parse_semver_tag(current_version)?;
  let candidate = parse_semver_tag(candidate_tag)?;
  if !candidate.pre.is_empty() {
    return Ok((candidate, false));
  }
  let newer = candidate.cmp_precedence(&current) == CmpOrdering::Greater;
  Ok((candidate, newer))
}

pub fn validate_update_url(url: &Url) -> Result<(), String> {
  if url.scheme() != "https" {
    return Err(format!("拒绝非 HTTPS 更新链接：{}", url.scheme()));
  }
  if !url.username().is_empty() || url.password().is_some() {
    return Err("拒绝包含认证信息的更新链接。".to_string());
  }
  if let Some(port) = url.port() {
    if port != 443 {
      return Err(format!("拒绝非常规端口的更新链接：{port}"));
    }
  }
  let host = match url.host() {
    Some(Host::Domain(domain)) => domain.to_ascii_lowercase(),
    _ => return Err("拒绝非域名主机的更新链接。".to_string()),
  };
  if !ALLOWED_UPDATE_HOSTS.iter().any(|allowed| *allowed == host) {
    return Err(format!("拒绝不受信任的更新下载域名：{host}"));
  }
  let lower_path = url.path().to_ascii_lowercase();
  if host == "github.com" {
    let expected_prefix =
      format!("/{GITHUB_OWNER}/{GITHUB_REPO}/releases/download/").to_ascii_lowercase();
    if !lower_path.starts_with(&expected_prefix) {
      return Err(format!(
        "拒绝非本仓库发布路径的 GitHub 更新链接：{}",
        url.path()
      ));
    }
  } else if host == "api.github.com" {
    let expected_prefix = format!("/repos/{GITHUB_OWNER}/{GITHUB_REPO}/").to_ascii_lowercase();
    if !lower_path.starts_with(&expected_prefix) {
      return Err(format!(
        "拒绝非本仓库 API 路径的 GitHub 更新链接：{}",
        url.path()
      ));
    }
  }
  Ok(())
}

pub fn validate_update_url_str(raw: &str) -> Result<Url, String> {
  let trimmed = raw.trim();
  let parsed = Url::parse(trimmed).map_err(|e| format!("无效的更新链接：{e}"))?;
  validate_update_url(&parsed)?;
  Ok(parsed)
}

pub fn sanitize_release_page_url(raw: &str) -> String {
  let trimmed = raw.trim();
  let Ok(url) = Url::parse(trimmed) else {
    return RELEASES_FALLBACK_URL.to_string();
  };
  if url.scheme() != "https"
    || !url.username().is_empty()
    || url.password().is_some()
    || matches!(url.port(), Some(port) if port != 443)
  {
    return RELEASES_FALLBACK_URL.to_string();
  }
  let is_github = matches!(url.host(), Some(Host::Domain(d)) if d.eq_ignore_ascii_case("github.com"));
  let expected_prefix = format!("/{GITHUB_OWNER}/{GITHUB_REPO}/");
  if is_github
    && url
      .path()
      .to_ascii_lowercase()
      .starts_with(&expected_prefix.to_ascii_lowercase())
  {
    url.to_string()
  } else {
    RELEASES_FALLBACK_URL.to_string()
  }
}

pub fn sanitize_installer_filename(raw: &str) -> Result<String, String> {
  if raw.is_empty() || raw != raw.trim() || raw.len() > 128 {
    return Err(format!("非法安装包文件名：{raw:?}"));
  }
  if raw.starts_with('.')
    || raw.contains("..")
    || raw.contains('/')
    || raw.contains('\\')
    || raw.contains(':')
    || raw.contains('\0')
  {
    return Err(format!("安装包文件名包含不安全路径字符：{raw:?}"));
  }
  if !raw
    .bytes()
    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
  {
    return Err(format!("安装包文件名包含不支持字符：{raw:?}"));
  }
  let lower = raw.to_ascii_lowercase();
  if !lower.ends_with(".exe") || raw.len() <= 4 {
    return Err(format!("安装包文件名必须以 .exe 结尾：{raw:?}"));
  }

  let components: Vec<Component<'_>> = Path::new(raw).components().collect();
  if components.len() != 1 {
    return Err(format!("安装包文件名必须为单一文件名：{raw:?}"));
  }
  match components[0] {
    Component::Normal(os) if os.to_str() == Some(raw) => Ok(raw.to_string()),
    _ => Err(format!("非法安装包文件名：{raw:?}")),
  }
}

pub fn normalize_sha256_hex(raw: &str) -> Result<String, String> {
  let trimmed = raw.trim();
  if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
    return Err("无效的 SHA-256 十六进制摘要格式。".to_string());
  }
  Ok(trimmed.to_ascii_lowercase())
}

pub fn parse_github_asset_digest(digest: &str) -> Result<String, String> {
  let trimmed = digest.trim();
  let prefix = trimmed.get(..7).ok_or_else(|| {
    "GitHub Asset digest 缺少 sha256: 前缀。".to_string()
  })?;
  if !prefix.eq_ignore_ascii_case("sha256:") {
    return Err(format!("不支持的 GitHub Asset digest 算法：{trimmed}"));
  }
  normalize_sha256_hex(&trimmed[7..])
}

fn normalize_checksum_entry_name(raw: &str) -> String {
  let mut s = raw.trim();
  if let Some(rest) = s.strip_prefix('*') {
    s = rest.trim();
  }
  if let Some(rest) = s.strip_prefix("./").or_else(|| s.strip_prefix(".\\")) {
    s = rest;
  }
  Path::new(s)
    .file_name()
    .and_then(|n| n.to_str())
    .unwrap_or(s)
    .to_string()
}

pub fn parse_sha256_file(
  content: &str,
  expected_filename: Option<&str>,
) -> Result<String, String> {
  let cleaned = content.strip_prefix('\u{feff}').unwrap_or(content);
  let mut entries: Vec<(String, Option<String>)> = Vec::new();

  for raw_line in cleaned.lines() {
    let line = raw_line.trim();
    if line.is_empty() || line.starts_with('#') {
      continue;
    }

    let mut split_idx = None;
    for (idx, ch) in line.char_indices() {
      if ch.is_whitespace() {
        split_idx = Some(idx);
        break;
      }
    }

    let (hash_part, file_part) = match split_idx {
      Some(idx) => {
        let rest = line[idx..].trim();
        let file = if rest.is_empty() {
          None
        } else {
          Some(normalize_checksum_entry_name(rest))
        };
        (&line[..idx], file)
      }
      None => (line, None),
    };

    if let Ok(hash) = normalize_sha256_hex(hash_part) {
      entries.push((hash, file_part));
    }
  }

  if entries.is_empty() {
    return Err("无法从 .sha256 文件解析出有效的 SHA-256 校验值。".to_string());
  }

  if let Some(target) = expected_filename {
    let matched: Vec<&str> = entries
      .iter()
      .filter_map(|(hash, file)| {
        file
          .as_deref()
          .filter(|name| name.eq_ignore_ascii_case(target))
          .map(|_| hash.as_str())
      })
      .collect();

    if !matched.is_empty() {
      let first = matched[0];
      if matched.iter().any(|h| *h != first) {
        return Err(".sha256 文件中存在冲突的重复校验条目，已终止安装。".to_string());
      }
      return Ok(first.to_string());
    }

    // Allow a bare single-hash file without a filename column.
    if entries.len() == 1 && entries[0].1.is_none() {
      return Ok(entries[0].0.clone());
    }

    return Err(format!(
      ".sha256 文件未包含目标安装包 {target} 的校验记录，已终止安装。"
    ));
  }

  let first = &entries[0].0;
  if entries.iter().any(|(h, _)| h != first) {
    return Err(".sha256 文件包含多个不同的校验值且未指定文件名。".to_string());
  }
  Ok(first.clone())
}

pub fn resolve_expected_sha256(
  api_digest: Option<&str>,
  sha256_file_hash: Option<&str>,
) -> Result<String, String> {
  let api_norm = match api_digest {
    Some(raw) => Some(normalize_sha256_hex(raw)?),
    None => None,
  };
  let file_norm = match sha256_file_hash {
    Some(raw) => Some(normalize_sha256_hex(raw)?),
    None => None,
  };

  match (api_norm, file_norm) {
    (Some(api_hash), Some(file_hash)) => {
      if api_hash != file_hash {
        return Err(
          "安全校验冲突：GitHub API 摘要与 .sha256 文件不一致，已终止安装。请前往 GitHub Releases 手动核验。"
            .to_string(),
        );
      }
      Ok(api_hash)
    }
    (Some(hash), None) | (None, Some(hash)) => Ok(hash),
    (None, None) => Err(
      "该发布版本缺少 SHA-256 校验信息，为保障安全无法自动安装，请前往 GitHub Releases 页面手动下载。"
        .to_string(),
    ),
  }
}

fn expected_windows_arch_token() -> &'static str {
  if cfg!(all(windows, target_arch = "aarch64")) {
    "arm64"
  } else if cfg!(all(windows, target_arch = "x86")) {
    "x86"
  } else {
    "x64"
  }
}

pub fn select_windows_installer_assets(
  assets: &[GitHubReleaseAsset],
) -> Option<SelectedReleaseAssets> {
  let arch = expected_windows_arch_token();
  let primary_suffix = format!("_{arch}-setup.exe");

  // Priority 1: TokenArena_*_<arch>-setup.exe
  let primary = assets.iter().find(|asset| {
    let Ok(name) = sanitize_installer_filename(&asset.name) else {
      return false;
    };
    let lower = name.to_ascii_lowercase();
    lower.starts_with("tokenarena_") && lower.ends_with(&primary_suffix)
  });

  // Priority 2: fallback tokenarena_*-setup.exe requiring the current target architecture.
  let installer = primary.or_else(|| {
    assets.iter().find(|asset| {
      sanitize_installer_filename(&asset.name)
        .map(|name| {
          let lower = name.to_ascii_lowercase();
          lower.starts_with("tokenarena_")
            && lower.contains(arch)
            && lower.ends_with("-setup.exe")
        })
        .unwrap_or(false)
    })
  })?;

  let expected_checksum_name = format!("{}.sha256", installer.name);
  let checksum_asset = assets
    .iter()
    .find(|asset| asset.name.eq_ignore_ascii_case(&expected_checksum_name));

  Some(SelectedReleaseAssets {
    installer_name: installer.name.clone(),
    installer_url: installer.browser_download_url.clone(),
    installer_size: installer.size,
    installer_digest: installer.digest.clone(),
    checksum_url: checksum_asset.map(|a| a.browser_download_url.clone()),
  })
}

pub fn evaluate_release(
  current_version: &str,
  release: &GitHubRelease,
) -> Result<UpdateCheckResult, String> {
  let current_clean = parse_semver_tag(current_version)?.to_string();
  let release_url = sanitize_release_page_url(&release.html_url);

  if release.draft || release.prerelease {
    return Ok(UpdateCheckResult {
      current_version: current_clean.clone(),
      latest_version: current_clean,
      tag_name: release.tag_name.clone(),
      has_update: false,
      release_url,
      published_at: release.published_at.clone(),
      release_notes: None,
      installer_name: None,
      installer_url: None,
      installer_size: None,
      checksum_url: None,
      expected_sha256: None,
      can_auto_install: false,
      unavailable_reason: Some("最新标签为草稿或预发布版本，已自动跳过。".to_string()),
    });
  }

  let (latest_semver, has_update) = is_newer_stable_version(&current_clean, &release.tag_name)?;
  let latest_clean = latest_semver.to_string();

  let selected = select_windows_installer_assets(&release.assets);
  let mut installer_name = None;
  let mut installer_url = None;
  let mut installer_size = None;
  let mut checksum_url = None;
  let mut expected_sha256 = None;
  let mut unavailable_reason = None;

  if let Some(assets) = selected {
    match validate_update_url_str(&assets.installer_url) {
      Ok(valid_url) => {
        installer_name = Some(assets.installer_name);
        installer_url = Some(valid_url.to_string());
        installer_size = assets.installer_size;

        if let Some(raw_checksum_url) = assets.checksum_url {
          match validate_update_url_str(&raw_checksum_url) {
            Ok(valid_checksum_url) => {
              checksum_url = Some(valid_checksum_url.to_string());
            }
            Err(err) => {
              unavailable_reason = Some(format!("校验文件链接未通过安全检查：{err}"));
            }
          }
        }

        if let Some(raw_digest) = assets.installer_digest.as_deref() {
          let trimmed = raw_digest.trim();
          if !trimmed.is_empty() {
            match parse_github_asset_digest(trimmed) {
              Ok(hex_hash) => {
                expected_sha256 = Some(hex_hash);
              }
              Err(err) => {
                if trimmed
                  .get(..7)
                  .map(|p| p.eq_ignore_ascii_case("sha256:"))
                  .unwrap_or(false)
                {
                  unavailable_reason = Some(format!("GitHub API 提供的 SHA-256 摘要无效：{err}"));
                }
              }
            }
          }
        }
      }
      Err(err) => {
        unavailable_reason = Some(format!("安装包下载链接未通过安全检查：{err}"));
      }
    }
  } else if has_update {
    unavailable_reason = Some(
      "该版本暂未找到匹配的 Windows 安装包（TokenArena_*_x64-setup.exe），请前往 GitHub Releases 页面查看。"
        .to_string(),
    );
  }

  let has_checksum_source = expected_sha256.is_some() || checksum_url.is_some();
  if has_update && installer_url.is_some() && !has_checksum_source && unavailable_reason.is_none() {
    unavailable_reason = Some(
      "该版本缺少 SHA-256 校验信息，为保障安全无法自动安装，请前往 GitHub Releases 页面手动下载。"
        .to_string(),
    );
  }

  let platform_supported = cfg!(windows);
  if has_update && !platform_supported && unavailable_reason.is_none() {
    unavailable_reason = Some(
      "内置自动安装仅支持 Windows 平台，请前往 GitHub Releases 页面手动下载。".to_string(),
    );
  }

  let can_auto_install = platform_supported
    && has_update
    && installer_url.is_some()
    && has_checksum_source
    && unavailable_reason.is_none();

  let release_notes = release
    .body
    .as_deref()
    .map(str::trim)
    .filter(|s| !s.is_empty())
    .map(|s| s.to_string());

  Ok(UpdateCheckResult {
    current_version: current_clean,
    latest_version: latest_clean,
    tag_name: release.tag_name.clone(),
    has_update,
    release_url,
    published_at: release.published_at.clone(),
    release_notes,
    installer_name,
    installer_url,
    installer_size,
    checksum_url,
    expected_sha256,
    can_auto_install,
    unavailable_reason,
  })
}

fn build_redirect_policy() -> reqwest::redirect::Policy {
  reqwest::redirect::Policy::custom(|attempt| {
    if attempt.previous().len() > MAX_REDIRECTS {
      return attempt.error("更新下载重定向次数过多，已终止。");
    }
    if let Err(err) = validate_update_url(attempt.url()) {
      return attempt.error(err);
    }
    attempt.follow()
  })
}

fn build_api_client(app_version: &str) -> Result<reqwest::Client, String> {
  reqwest::Client::builder()
    .user_agent(format!("TokenArena-Desktop/{app_version}"))
    .https_only(true)
    .redirect(build_redirect_policy())
    .connect_timeout(Duration::from_secs(10))
    .timeout(Duration::from_secs(20))
    .build()
    .map_err(|e| format!("初始化更新 HTTP 客户端失败：{e}"))
}

fn build_download_client(app_version: &str) -> Result<reqwest::Client, String> {
  reqwest::Client::builder()
    .user_agent(format!("TokenArena-Desktop/{app_version}"))
    .https_only(true)
    .redirect(build_redirect_policy())
    .connect_timeout(Duration::from_secs(15))
    .read_timeout(Duration::from_secs(60))
    .build()
    .map_err(|e| format!("初始化更新下载客户端失败：{e}"))
}

async fn fetch_latest_release(current_version: &str) -> Result<UpdateCheckResult, String> {
  let api_url = validate_update_url_str(LATEST_RELEASE_API_URL)?;
  let client = build_api_client(current_version)?;

  let response = client
    .get(api_url)
    .header(ACCEPT, "application/vnd.github+json")
    .send()
    .await
    .map_err(|e| format!("连接 GitHub 检查更新失败：{e}"))?;

  let status = response.status();
  let rate_limited = status == reqwest::StatusCode::TOO_MANY_REQUESTS
    || (status == reqwest::StatusCode::FORBIDDEN
      && response
        .headers()
        .get("x-ratelimit-remaining")
        .and_then(|v| v.to_str().ok())
        == Some("0"));
  if rate_limited {
    return Err(
      "GitHub API 请求频率受限，请稍后再试或前往 GitHub Releases 页面查看最新版本。".to_string(),
    );
  }
  if status == reqwest::StatusCode::FORBIDDEN {
    return Err(
      "访问 GitHub API 被拒绝（HTTP 403），请检查网络代理或前往 GitHub Releases 页面查看。"
        .to_string(),
    );
  }
  if status == reqwest::StatusCode::NOT_FOUND {
    return Err("未找到已发布的正式版本，请前往 GitHub Releases 页面查看。".to_string());
  }
  if !status.is_success() {
    return Err(format!(
      "检查更新失败：GitHub 返回 HTTP 状态码 {}。",
      status.as_u16()
    ));
  }

  let release: GitHubRelease = response
    .json()
    .await
    .map_err(|e| format!("解析 GitHub Release 响应失败：{e}"))?;

  evaluate_release(current_version, &release)
}

async fn fetch_sha256_file_hash(
  client: &reqwest::Client,
  checksum_url: &str,
  installer_name: &str,
) -> Result<String, String> {
  let valid_url = validate_update_url_str(checksum_url)?;
  let response = client
    .get(valid_url)
    .send()
    .await
    .map_err(|e| format!("下载 .sha256 校验文件失败：{e}"))?;

  let status = response.status();
  if !status.is_success() {
    return Err(format!(
      "下载 .sha256 校验文件失败：HTTP {}。",
      status.as_u16()
    ));
  }
  if let Some(len) = response.content_length() {
    if len > MAX_CHECKSUM_FILE_BYTES as u64 {
      return Err(".sha256 校验文件体积异常，已终止下载。".to_string());
    }
  }

  let mut stream = response.bytes_stream();
  let mut buf = Vec::with_capacity(256);
  while let Some(chunk_res) = stream.next().await {
    let chunk = chunk_res.map_err(|e| format!("读取 .sha256 校验文件失败：{e}"))?;
    if buf.len().saturating_add(chunk.len()) > MAX_CHECKSUM_FILE_BYTES {
      return Err(".sha256 校验文件体积超出限制，已终止下载。".to_string());
    }
    buf.extend_from_slice(&chunk);
  }

  let text = String::from_utf8(buf)
    .map_err(|_| ".sha256 校验文件不是有效的 UTF-8 文本。".to_string())?;
  parse_sha256_file(&text, Some(installer_name))
}

pub fn get_update_staging_dir() -> PathBuf {
  get_state_dir().join(UPDATE_DIR_NAME)
}

fn ensure_not_symlink(path: &Path) -> Result<(), String> {
  match std::fs::symlink_metadata(path) {
    Ok(meta) if meta.file_type().is_symlink() => Err(format!(
      "拒绝使用符号链接作为更新暂存路径：{}",
      path.display()
    )),
    Ok(_) => Ok(()),
    Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
    Err(err) => Err(format!("检查更新暂存路径失败 {}：{err}", path.display())),
  }
}

fn remove_dir_no_follow(dir: &Path) {
  let Ok(meta) = std::fs::symlink_metadata(dir) else {
    return;
  };
  if meta.file_type().is_symlink() {
    let _ = std::fs::remove_file(dir).or_else(|_| std::fs::remove_dir(dir));
    return;
  }
  if !meta.file_type().is_dir() {
    let _ = std::fs::remove_file(dir);
    return;
  }
  if let Ok(entries) = std::fs::read_dir(dir) {
    for entry in entries.flatten() {
      let path = entry.path();
      if let Ok(child_meta) = std::fs::symlink_metadata(&path) {
        if child_meta.file_type().is_symlink() {
          let _ = std::fs::remove_file(&path).or_else(|_| std::fs::remove_dir(&path));
        } else if child_meta.file_type().is_dir() {
          remove_dir_no_follow(&path);
        } else {
          let _ = std::fs::remove_file(&path);
        }
      }
    }
  }
  let _ = std::fs::remove_dir(dir);
}

pub fn create_run_staging_dir(base_dir: &Path) -> Result<PathBuf, String> {
  ensure_not_symlink(base_dir)?;
  ensure_private_dir(base_dir)?;
  let ms = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_millis())
    .unwrap_or(0);
  let seq = RUN_STAGING_SEQ.fetch_add(1, Ordering::Relaxed);
  let run_dir = base_dir.join(format!("run-{}-{ms}-{seq}", std::process::id()));
  ensure_not_symlink(&run_dir)?;
  ensure_private_dir(&run_dir)
    .map_err(|e| format!("无法创建本次更新暂存目录 {}：{e}", run_dir.display()))?;
  Ok(run_dir)
}

pub fn clean_stale_update_dir(dir: &Path) -> Result<(), String> {
  ensure_not_symlink(dir)?;
  ensure_private_dir(dir)
    .map_err(|e| format!("无法创建更新临时目录 {}：{e}", dir.display()))?;
  let entries = std::fs::read_dir(dir)
    .map_err(|e| format!("无法读取更新临时目录 {}：{e}", dir.display()))?;
  for entry in entries.flatten() {
    let path = entry.path();
    let Ok(meta) = std::fs::symlink_metadata(&path) else {
      continue;
    };
    if meta.file_type().is_symlink() {
      // Unlink symlinks/junctions directly without traversing into target paths.
      let _ = std::fs::remove_file(&path).or_else(|_| std::fs::remove_dir(&path));
    } else if meta.file_type().is_dir() {
      remove_dir_no_follow(&path);
    } else {
      let _ = std::fs::remove_file(&path);
    }
  }
  Ok(())
}

/// Re-opens the finalized installer directly from disk (denying concurrent write/delete
/// sharing on Windows) and confirms its SHA-256 matches `expected_hex`.
fn open_readonly_and_verify_sha256(
  path: &Path,
  expected_hex: &str,
) -> Result<(std::fs::File, u64), String> {
  let lmeta = std::fs::symlink_metadata(path)
    .map_err(|e| format!("无法读取安装包文件元数据：{e}"))?;
  if lmeta.file_type().is_symlink() || !lmeta.file_type().is_file() {
    return Err("拒绝执行非常规文件或符号链接安装包。".to_string());
  }

  let mut opts = OpenOptions::new();
  opts.read(true);
  #[cfg(windows)]
  {
    use std::os::windows::fs::OpenOptionsExt;
    // Allow CreateProcessW / loader read+execute while denying concurrent writes or deletion.
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    opts.share_mode(FILE_SHARE_READ);
  }

  let mut file = opts
    .open(path)
    .map_err(|e| format!("重新打开安装包进行完整性复核失败：{e}"))?;

  let meta = file
    .metadata()
    .map_err(|e| format!("读取已打开安装包元数据失败：{e}"))?;
  if !meta.is_file() {
    return Err("安装包目标不是常规文件，已终止安装。".to_string());
  }

  let mut hasher = Sha256::new();
  let mut buf = [0u8; 64 * 1024];
  let mut total: u64 = 0;
  loop {
    let n = file
      .read(&mut buf)
      .map_err(|e| format!("读取安装包复核 SHA-256 失败：{e}"))?;
    if n == 0 {
      break;
    }
    total = total.saturating_add(n as u64);
    if total > MAX_INSTALLER_BYTES {
      return Err("安装包磁盘复核体积超出安全限制，已终止安装。".to_string());
    }
    hasher.update(&buf[..n]);
  }

  if total == 0 {
    return Err("安装包为空文件，已终止安装。".to_string());
  }

  let actual_hex = hex::encode(hasher.finalize());
  if actual_hex != expected_hex {
    return Err(format!(
      "安装包落盘后 SHA-256 复核失败（文件可能已被篡改），已终止安装。预期 {}...，实际 {}...",
      &expected_hex[..12],
      &actual_hex[..12],
    ));
  }

  Ok((file, total))
}

pub fn verify_file_sha256_on_disk(path: &Path, expected_sha256: &str) -> Result<u64, String> {
  let expected_hex = normalize_sha256_hex(expected_sha256)?;
  let (_file, size) = open_readonly_and_verify_sha256(path, &expected_hex)?;
  Ok(size)
}

fn is_retryable_rename_error(err: &std::io::Error) -> bool {
  err.kind() == std::io::ErrorKind::PermissionDenied
    || matches!(err.raw_os_error(), Some(5) | Some(32))
}

async fn rename_with_retry(from: &Path, to: &Path) -> Result<(), std::io::Error> {
  let mut last_err = None;
  for attempt in 0..RENAME_MAX_ATTEMPTS {
    let _ = tokio::fs::remove_file(to).await;
    match tokio::fs::rename(from, to).await {
      Ok(()) => return Ok(()),
      Err(err) => {
        if attempt + 1 < RENAME_MAX_ATTEMPTS && is_retryable_rename_error(&err) {
          last_err = Some(err);
          tokio::time::sleep(RENAME_RETRY_DELAY).await;
        } else {
          return Err(err);
        }
      }
    }
  }
  Err(last_err.unwrap_or_else(|| std::io::Error::other("rename failed after retries")))
}

fn compute_percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
  let total = total.filter(|&t| t > 0)?;
  let pct = ((downloaded as u128).saturating_mul(100) / (total as u128)).min(100) as u8;
  Some(pct)
}

pub async fn verify_and_finalize_stream<S, B, E, F>(
  mut stream: S,
  update_dir: &Path,
  installer_name: &str,
  expected_sha256: &str,
  total_bytes: Option<u64>,
  mut on_progress: F,
) -> Result<PathBuf, String>
where
  S: Stream<Item = Result<B, E>> + Unpin,
  B: AsRef<[u8]>,
  E: std::fmt::Display,
  F: FnMut(UpdateProgressEvent),
{
  let safe_name = sanitize_installer_filename(installer_name)?;
  let expected_hex = normalize_sha256_hex(expected_sha256)?;

  if let Some(total) = total_bytes {
    if total > MAX_INSTALLER_BYTES {
      return Err("安装包体积超出安全限制，已终止下载。".to_string());
    }
  }

  let dir_for_setup = update_dir.to_path_buf();
  tokio::task::spawn_blocking(move || {
    ensure_not_symlink(&dir_for_setup)?;
    ensure_private_dir(&dir_for_setup)
  })
  .await
  .map_err(|e| format!("准备更新暂存目录任务异常：{e}"))??;

  let part_path = update_dir.join(format!("{safe_name}.part"));
  let final_path = update_dir.join(&safe_name);
  let _ = tokio::fs::remove_file(&part_path).await;

  let mut file = tokio::fs::File::create(&part_path)
    .await
    .map_err(|e| format!("创建临时安装包文件失败：{e}"))?;

  let mut hasher = Sha256::new();
  let mut downloaded_bytes: u64 = 0;
  let mut last_emit = Instant::now()
    .checked_sub(PROGRESS_EMIT_INTERVAL)
    .unwrap_or_else(Instant::now);
  let mut last_percent: Option<u8> = None;

  on_progress(UpdateProgressEvent {
    phase: "downloading".to_string(),
    downloaded_bytes: 0,
    total_bytes,
    percent: compute_percent(0, total_bytes),
    message: "正在下载更新安装包...".to_string(),
  });

  while let Some(chunk_res) = stream.next().await {
    let chunk = match chunk_res {
      Ok(c) => c,
      Err(err) => {
        drop(file);
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err(format!("下载安装包中断：{err}"));
      }
    };
    let bytes = chunk.as_ref();
    downloaded_bytes = downloaded_bytes.saturating_add(bytes.len() as u64);
    if downloaded_bytes > MAX_INSTALLER_BYTES {
      drop(file);
      let _ = tokio::fs::remove_file(&part_path).await;
      return Err("下载体积超出安全上限，已删除临时文件并终止安装。".to_string());
    }

    hasher.update(bytes);
    if let Err(err) = file.write_all(bytes).await {
      drop(file);
      let _ = tokio::fs::remove_file(&part_path).await;
      return Err(format!("写入临时安装包失败：{err}"));
    }

    let pct = compute_percent(downloaded_bytes, total_bytes);
    if last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL || pct != last_percent {
      last_emit = Instant::now();
      last_percent = pct;
      on_progress(UpdateProgressEvent {
        phase: "downloading".to_string(),
        downloaded_bytes,
        total_bytes,
        percent: pct,
        message: "正在下载更新安装包...".to_string(),
      });
    }
  }

  if let Err(err) = file.flush().await {
    drop(file);
    let _ = tokio::fs::remove_file(&part_path).await;
    return Err(format!("刷新安装包缓冲区失败：{err}"));
  }
  if let Err(err) = file.sync_all().await {
    drop(file);
    let _ = tokio::fs::remove_file(&part_path).await;
    return Err(format!("落盘临时安装包失败：{err}"));
  }
  drop(file);

  if downloaded_bytes == 0 {
    let _ = tokio::fs::remove_file(&part_path).await;
    return Err("下载的安装包为空文件，已终止安装。".to_string());
  }

  on_progress(UpdateProgressEvent {
    phase: "verifying".to_string(),
    downloaded_bytes,
    total_bytes: total_bytes.or(Some(downloaded_bytes)),
    percent: Some(100),
    message: "正在校验安装包 SHA-256 完整性...".to_string(),
  });

  let actual_hex = hex::encode(hasher.finalize());
  if actual_hex != expected_hex {
    let _ = tokio::fs::remove_file(&part_path).await;
    return Err(format!(
      "安装包 SHA-256 校验失败（文件可能损坏或被篡改），已删除临时文件。预期 {}...，实际 {}...",
      &expected_hex[..12],
      &actual_hex[..12],
    ));
  }

  if let Err(err) = rename_with_retry(&part_path, &final_path).await {
    let _ = tokio::fs::remove_file(&part_path).await;
    return Err(format!("重命名已校验安装包失败：{err}"));
  }

  // Re-hash the finalized file directly from disk after rename to verify persistence integrity.
  let recheck_path = final_path.clone();
  let recheck_hex = expected_hex.clone();
  let recheck = tokio::task::spawn_blocking(move || {
    verify_file_sha256_on_disk(&recheck_path, &recheck_hex)
  })
  .await
  .map_err(|e| format!("安装包磁盘完整性复核任务异常：{e}"))?;

  if let Err(err) = recheck {
    let _ = tokio::fs::remove_file(&final_path).await;
    return Err(err);
  }

  Ok(final_path)
}

fn emit_progress(app: &AppHandle, event: UpdateProgressEvent) {
  if app.get_webview_window("main").is_some() {
    let _ = app.emit("update-progress", event);
  }
}

/// Extension hook for Windows Authenticode verification (`WinVerifyTrust` via `wintrust.dll`).
/// Release installers are currently unsigned and verified via reconciled SHA-256 digests plus
/// read-only share locking; when a code-signing certificate is provisioned in CI, enable
/// `Win32_Security_WinTrust` in `windows-sys` and enforce publisher verification here.
#[cfg(windows)]
fn verify_authenticode_signature_hook(_path: &Path) -> Result<(), String> {
  Ok(())
}

#[cfg(windows)]
fn launch_installer(path: &Path, expected_sha256: &str) -> Result<(), String> {
  let expected_hex = normalize_sha256_hex(expected_sha256)?;
  // Hold a FILE_SHARE_READ-only handle across re-hashing and process creation so no concurrent
  // process can overwrite or swap the finalized .exe in the TOCTOU window before CreateProcessW.
  let (locked_handle, _size) = open_readonly_and_verify_sha256(path, &expected_hex)?;
  verify_authenticode_signature_hook(path)?;

  // Spawn the interactive currentUser NSIS wizard directly without CREATE_NO_WINDOW
  // and outside any Job Object so it survives TokenArena's graceful exit.
  let spawn_res = std::process::Command::new(path)
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::null())
    .stderr(std::process::Stdio::null())
    .spawn()
    .map_err(|e| format!("启动安装程序失败：{e}"));

  drop(locked_handle);
  spawn_res?;
  Ok(())
}

#[cfg(not(windows))]
fn launch_installer(_path: &Path, _expected_sha256: &str) -> Result<(), String> {
  Err("内置自动安装仅支持 Windows 平台，请前往 GitHub Releases 页面手动下载。".to_string())
}

pub async fn check_for_update_impl(
  app: &AppHandle,
  state: &AppState,
) -> Result<UpdateCheckResult, String> {
  let current_version = app.package_info().version.to_string();
  let result = fetch_latest_release(&current_version).await?;
  let mut cached = state
    .latest_update_check
    .lock()
    .unwrap_or_else(|e| e.into_inner());
  *cached = Some(CachedUpdateCheck {
    result: result.clone(),
    checked_at: Instant::now(),
  });
  Ok(result)
}

pub async fn download_and_install_update_impl(
  app: &AppHandle,
  state: &AppState,
  expected_version: Option<String>,
) -> Result<(), String> {
  let mut guard = UpdateInProgressGuard::acquire(&state.update_in_progress)?;
  let current_version = app.package_info().version.to_string();

  let run_result = async {
    if !cfg!(windows) {
      return Err(
        "内置自动安装仅支持 Windows 平台，请前往 GitHub Releases 页面手动下载。".to_string(),
      );
    }

    let normalized_expected = expected_version
      .as_deref()
      .map(strip_leading_v)
      .filter(|v| !v.is_empty())
      .map(str::to_string);

    let cached_release = state
      .latest_update_check
      .lock()
      .unwrap_or_else(|e| e.into_inner())
      .clone();

    let release_info = match cached_release {
      Some(cached)
        if cached.checked_at.elapsed() < UPDATE_CHECK_CACHE_TTL
          && cached.result.has_update
          && cached.result.can_auto_install
          && normalized_expected
            .as_deref()
            .map(|v| v == cached.result.latest_version)
            .unwrap_or(true) =>
      {
        cached.result
      }
      _ => {
        let fresh = fetch_latest_release(&current_version).await?;
        {
          let mut cached = state
            .latest_update_check
            .lock()
            .unwrap_or_else(|e| e.into_inner());
          *cached = Some(CachedUpdateCheck {
            result: fresh.clone(),
            checked_at: Instant::now(),
          });
        }
        if let Some(expected) = normalized_expected.as_deref() {
          if fresh.latest_version != expected {
            return Err(format!(
              "远端最新版本已变更为 v{}（预期 v{}），请重新检查更新后再确认安装。",
              fresh.latest_version, expected
            ));
          }
        }
        fresh
      }
    };

    if !release_info.has_update {
      return Err("当前已是最新版本，无需更新。".to_string());
    }

    let installer_name = release_info
      .installer_name
      .as_deref()
      .ok_or_else(|| {
        release_info
          .unavailable_reason
          .clone()
          .unwrap_or_else(|| "未找到可用的 Windows 安装包，请前往 GitHub Releases 手动下载。".to_string())
      })?;
    let safe_installer_name = sanitize_installer_filename(installer_name)?;

    let installer_url_str = release_info
      .installer_url
      .as_deref()
      .ok_or_else(|| "缺少有效的安装包下载链接。".to_string())?;
    let installer_url = validate_update_url_str(installer_url_str)?;

    if !release_info.can_auto_install {
      return Err(
        release_info
          .unavailable_reason
          .clone()
          .unwrap_or_else(|| "该版本暂不支持自动安装，请前往 GitHub Releases 页面手动下载。".to_string()),
      );
    }

    emit_progress(
      app,
      UpdateProgressEvent {
        phase: "fetching_checksum".to_string(),
        downloaded_bytes: 0,
        total_bytes: release_info.installer_size,
        percent: None,
        message: "正在获取并核验 SHA-256 校验信息...".to_string(),
      },
    );

    let api_client = build_api_client(&current_version)?;
    let sha256_file_hash = match release_info.checksum_url.as_deref() {
      Some(url) => Some(fetch_sha256_file_hash(&api_client, url, &safe_installer_name).await?),
      None => None,
    };

    let expected_sha256 = resolve_expected_sha256(
      release_info.expected_sha256.as_deref(),
      sha256_file_hash.as_deref(),
    )?;

    let base_staging_dir = get_update_staging_dir();
    let run_staging_dir = tokio::task::spawn_blocking(move || {
      clean_stale_update_dir(&base_staging_dir)?;
      create_run_staging_dir(&base_staging_dir)
    })
    .await
    .map_err(|e| format!("初始化更新暂存目录任务异常：{e}"))??;

    let download_client = build_download_client(&current_version)?;
    let response = download_client
      .get(installer_url)
      .send()
      .await
      .map_err(|e| format!("请求安装包下载失败：{e}"))?;

    let status = response.status();
    if !status.is_success() {
      return Err(format!(
        "下载安装包失败：服务器返回 HTTP {}。",
        status.as_u16()
      ));
    }

    let total_bytes = response.content_length().or(release_info.installer_size);
    let stream = response.bytes_stream();
    let app_for_progress = app.clone();
    let verified_installer_path = verify_and_finalize_stream(
      stream,
      &run_staging_dir,
      &safe_installer_name,
      &expected_sha256,
      total_bytes,
      move |ev| emit_progress(&app_for_progress, ev),
    )
    .await?;

    let final_size = tokio::fs::metadata(&verified_installer_path)
      .await
      .map(|m| m.len())
      .unwrap_or(total_bytes.unwrap_or(0));

    emit_progress(
      app,
      UpdateProgressEvent {
        phase: "launching".to_string(),
        downloaded_bytes: final_size,
        total_bytes: Some(final_size),
        percent: Some(100),
        message: "校验通过，正在启动安装向导并退出当前应用...".to_string(),
      },
    );

    let launch_path = verified_installer_path.clone();
    let launch_sha = expected_sha256.clone();
    tokio::task::spawn_blocking(move || launch_installer(&launch_path, &launch_sha))
      .await
      .map_err(|e| format!("启动安装向导任务异常：{e}"))??;

    // Keep update_in_progress locked during the short exit handoff so no second launch races.
    guard.disarm();
    let exit_app = app.clone();
    tauri::async_runtime::spawn(async move {
      tokio::time::sleep(EXIT_HANDOFF_DELAY).await;
      let st = exit_app.state::<AppState>();
      st.is_quitting.store(true, Ordering::SeqCst);
      // Wait briefly for any active scan/sync worker to finish flushing SQLite/status before exiting.
      let _worker_drain = tokio::time::timeout(
        WORKER_EXIT_DRAIN_TIMEOUT,
        st.worker_lock.lock(),
      )
      .await;
      exit_app.exit(0);
    });

    Ok(())
  }
  .await;

  if let Err(ref err_msg) = run_result {
    emit_progress(
      app,
      UpdateProgressEvent {
        phase: "error".to_string(),
        downloaded_bytes: 0,
        total_bytes: None,
        percent: None,
        message: err_msg.clone(),
      },
    );
  }

  run_result
}

#[cfg(test)]
mod tests {
  use super::*;
  use futures_util::stream;

  fn make_temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
      .duration_since(UNIX_EPOCH)
      .unwrap()
      .as_nanos();
    let dir = std::env::temp_dir().join(format!("{prefix}-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
  }

  fn sample_sha256(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
  }

  #[test]
  fn semver_comparison_handles_newer_equal_older_prerelease_and_leading_v() {
    assert_eq!(is_newer_stable_version("0.33.1", "v0.33.2").unwrap().1, true);
    assert_eq!(is_newer_stable_version("0.33.1", "V0.34.0").unwrap().1, true);
    assert_eq!(is_newer_stable_version("0.33.1", "1.0.0").unwrap().1, true);
    assert_eq!(is_newer_stable_version("0.33.1", "v0.33.1").unwrap().1, false);
    assert_eq!(is_newer_stable_version("0.33.1", "0.33.1").unwrap().1, false);
    assert_eq!(is_newer_stable_version("0.33.1", "v0.33.0").unwrap().1, false);
    assert_eq!(is_newer_stable_version("0.33.1", "v0.32.9").unwrap().1, false);
    assert_eq!(
      is_newer_stable_version("0.33.1", "v0.34.0-beta.1").unwrap().1,
      false
    );
    assert_eq!(
      is_newer_stable_version("0.34.0-rc.1", "v0.34.0").unwrap().1,
      true
    );
    assert!(is_newer_stable_version("0.33.1", "not-a-semver").is_err());
  }

  #[test]
  fn asset_selection_matches_primary_nsis_and_sha256_and_fallback() {
    let assets = vec![
      GitHubReleaseAsset {
        name: "TokenArena_0.33.1_x64-setup.exe".to_string(),
        browser_download_url:
          "https://github.com/GuJi08233/TokenArena/releases/download/v0.33.1/TokenArena_0.33.1_x64-setup.exe"
            .to_string(),
        size: Some(45_000_000),
        digest: Some(format!("sha256:{}", "a".repeat(64))),
      },
      GitHubReleaseAsset {
        name: "TokenArena_0.33.1_x64-setup.exe.sha256".to_string(),
        browser_download_url:
          "https://github.com/GuJi08233/TokenArena/releases/download/v0.33.1/TokenArena_0.33.1_x64-setup.exe.sha256"
            .to_string(),
        size: Some(98),
        digest: None,
      },
    ];

    let selected = select_windows_installer_assets(&assets).unwrap();
    assert_eq!(selected.installer_name, "TokenArena_0.33.1_x64-setup.exe");
    assert!(selected.checksum_url.is_some());
    assert!(selected.installer_digest.is_some());

    let fallback_assets = vec![
      GitHubReleaseAsset {
        name: "CustomApp-x64-setup.exe".to_string(),
        browser_download_url:
          "https://github.com/GuJi08233/TokenArena/releases/download/v0.34.0/CustomApp-x64-setup.exe"
            .to_string(),
        size: Some(100),
        digest: None,
      },
      GitHubReleaseAsset {
        name: "TokenArena_0.34.0_arm64-setup.exe".to_string(),
        browser_download_url:
          "https://github.com/GuJi08233/TokenArena/releases/download/v0.34.0/TokenArena_0.34.0_arm64-setup.exe"
            .to_string(),
        size: Some(150),
        digest: None,
      },
      GitHubReleaseAsset {
        name: "TokenArena_0.34.0_x64_en-US-setup.exe".to_string(),
        browser_download_url:
          "https://github.com/GuJi08233/TokenArena/releases/download/v0.34.0/TokenArena_0.34.0_x64_en-US-setup.exe"
            .to_string(),
        size: Some(200),
        digest: None,
      },
      GitHubReleaseAsset {
        name: "TokenArena_0.34.0_x64_en-US-setup.exe.sha256".to_string(),
        browser_download_url:
          "https://github.com/GuJi08233/TokenArena/releases/download/v0.34.0/TokenArena_0.34.0_x64_en-US-setup.exe.sha256"
            .to_string(),
        size: Some(90),
        digest: None,
      },
    ];
    let fallback = select_windows_installer_assets(&fallback_assets).unwrap();
    if cfg!(all(windows, target_arch = "aarch64")) {
      assert_eq!(fallback.installer_name, "TokenArena_0.34.0_arm64-setup.exe");
    } else {
      assert_eq!(fallback.installer_name, "TokenArena_0.34.0_x64_en-US-setup.exe");
      assert!(fallback.checksum_url.unwrap().ends_with(".sha256"));
    }

    // Reject foreign asset prefixes even if they match *-x64-setup.exe
    let foreign_only = vec![GitHubReleaseAsset {
      name: "OtherApp_0.34.0_x64-setup.exe".to_string(),
      browser_download_url:
        "https://github.com/GuJi08233/TokenArena/releases/download/v0.34.0/OtherApp_0.34.0_x64-setup.exe"
          .to_string(),
      size: Some(100),
      digest: None,
    }];
    assert!(select_windows_installer_assets(&foreign_only).is_none());

    // Reject traversal asset names
    let malicious_assets = vec![GitHubReleaseAsset {
      name: "../TokenArena_0.34.0_x64-setup.exe".to_string(),
      browser_download_url:
        "https://github.com/GuJi08233/TokenArena/releases/download/v0.34.0/evil.exe".to_string(),
      size: Some(123),
      digest: None,
    }];
    assert!(select_windows_installer_assets(&malicious_assets).is_none());
  }

  #[test]
  fn sha256_file_and_asset_digest_parsing_and_conflict_resolution() {
    let hash_a = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let hash_a_upper = hash_a.to_ascii_uppercase();
    let hash_b = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

    // Standard sha256sum format from release.yml
    let file_content = format!("{hash_a_upper}  TokenArena_0.33.1_x64-setup.exe\n");
    assert_eq!(
      parse_sha256_file(&file_content, Some("TokenArena_0.33.1_x64-setup.exe")).unwrap(),
      hash_a
    );

    // GNU binary-mode asterisk prefix + BOM + CRLF
    let gnu_content = format!("\u{feff}{hash_a} *TokenArena_0.33.1_x64-setup.exe\r\n");
    assert_eq!(
      parse_sha256_file(&gnu_content, Some("TokenArena_0.33.1_x64-setup.exe")).unwrap(),
      hash_a
    );

    // Bare single hash file
    assert_eq!(
      parse_sha256_file(&format!("{hash_a}\n"), Some("TokenArena_0.33.1_x64-setup.exe")).unwrap(),
      hash_a
    );

    // Filename mismatch fails closed
    assert!(parse_sha256_file(&file_content, Some("OtherInstaller_x64-setup.exe")).is_err());

    // GitHub API asset.digest parsing
    assert_eq!(
      parse_github_asset_digest(&format!("sha256:{hash_a_upper}")).unwrap(),
      hash_a
    );
    assert!(parse_github_asset_digest(&format!("sha512:{hash_a}")).is_err());
    assert!(parse_github_asset_digest("sha256:short").is_err());

    // Reconciliation: matching succeeds, conflicting fails closed, both missing fails closed
    assert_eq!(
      resolve_expected_sha256(Some(&hash_a_upper), Some(hash_a)).unwrap(),
      hash_a
    );
    assert_eq!(resolve_expected_sha256(Some(hash_a), None).unwrap(), hash_a);
    assert_eq!(resolve_expected_sha256(None, Some(hash_a)).unwrap(), hash_a);
    assert!(resolve_expected_sha256(Some(hash_a), Some(hash_b)).is_err());
    assert!(resolve_expected_sha256(None, None).is_err());
  }

  #[test]
  fn url_allowlist_validates_scheme_host_port_and_userinfo() {
    let valid_urls = [
      "https://api.github.com/repos/GuJi08233/TokenArena/releases/latest",
      "https://github.com/GuJi08233/TokenArena/releases/download/v0.34.0/TokenArena_0.34.0_x64-setup.exe",
      "https://objects.githubusercontent.com/github-production-release-asset/123",
      "https://release-assets.githubusercontent.com/github-production-release-asset/456",
      "https://github-releases.githubusercontent.com/789",
      "https://GITHUB.COM:443/GuJi08233/TokenArena/releases/download/v0.34.0/TokenArena_0.34.0_x64-setup.exe",
    ];
    for u in valid_urls {
      assert!(validate_update_url_str(u).is_ok(), "expected valid: {u}");
    }

    let invalid_urls = [
      "http://github.com/GuJi08233/TokenArena/releases/download/v0.34.0/TokenArena_0.34.0_x64-setup.exe",
      "http://api.github.com/repos/GuJi08233/TokenArena/releases/latest",
      "https://github.com/other/repo/releases/download/v0.34.0/TokenArena_0.34.0_x64-setup.exe",
      "https://github.com/GuJi08233/TokenArena/releases/latest",
      "https://api.github.com/repos/other/repo/releases/latest",
      "https://evil.example.com/TokenArena_0.34.0_x64-setup.exe",
      "https://github.com.evil.com/TokenArena_0.34.0_x64-setup.exe",
      "https://api.github.com@evil.com/releases/latest",
      "https://user:pass@github.com/GuJi08233/TokenArena/releases/download/v0.34.0/x.exe",
      "https://github.com:8443/GuJi08233/TokenArena/releases/download/v0.34.0/x.exe",
      "https://127.0.0.1/TokenArena_0.34.0_x64-setup.exe",
      "file:///C:/Windows/System32/calc.exe",
    ];
    for u in invalid_urls {
      assert!(validate_update_url_str(u).is_err(), "expected rejected: {u}");
    }

    assert_eq!(
      sanitize_release_page_url("https://github.com/GuJi08233/TokenArena/releases/tag/v0.34.0"),
      "https://github.com/GuJi08233/TokenArena/releases/tag/v0.34.0"
    );
    assert_eq!(
      sanitize_release_page_url("https://evil.com/phishing"),
      RELEASES_FALLBACK_URL
    );
  }

  #[test]
  fn basename_sanitization_rejects_traversal_and_non_exe() {
    assert_eq!(
      sanitize_installer_filename("TokenArena_0.34.0_x64-setup.exe").unwrap(),
      "TokenArena_0.34.0_x64-setup.exe"
    );

    let bad_names = [
      "",
      ".exe",
      ".hidden.exe",
      "../evil.exe",
      "..\\evil.exe",
      "sub/TokenArena_0.34.0_x64-setup.exe",
      "sub\\TokenArena_0.34.0_x64-setup.exe",
      "C:evil.exe",
      "TokenArena_0.34.0_x64-setup.msi",
      "TokenArena 0.34.0.exe",
      " TokenArena_0.34.0_x64-setup.exe",
      "TokenArena\0.exe",
    ];
    for bad in bad_names {
      assert!(
        sanitize_installer_filename(bad).is_err(),
        "expected rejected filename: {bad:?}"
      );
    }
  }

  #[test]
  fn evaluate_release_skips_draft_prerelease_and_flags_missing_checksum() {
    let draft = GitHubRelease {
      tag_name: "v0.99.0".to_string(),
      html_url: "https://github.com/GuJi08233/TokenArena/releases/tag/v0.99.0".to_string(),
      draft: true,
      prerelease: false,
      published_at: None,
      body: Some("draft".to_string()),
      assets: vec![],
    };
    let draft_res = evaluate_release("0.33.1", &draft).unwrap();
    assert!(!draft_res.has_update);
    assert!(!draft_res.can_auto_install);

    let missing_hash = GitHubRelease {
      tag_name: "v0.34.0".to_string(),
      html_url: "https://github.com/GuJi08233/TokenArena/releases/tag/v0.34.0".to_string(),
      draft: false,
      prerelease: false,
      published_at: Some("2026-12-07T00:00:00Z".to_string()),
      body: Some("Release notes".to_string()),
      assets: vec![GitHubReleaseAsset {
        name: "TokenArena_0.34.0_x64-setup.exe".to_string(),
        browser_download_url:
          "https://github.com/GuJi08233/TokenArena/releases/download/v0.34.0/TokenArena_0.34.0_x64-setup.exe"
            .to_string(),
        size: Some(40_000_000),
        digest: None,
      }],
    };
    let missing_res = evaluate_release("0.33.1", &missing_hash).unwrap();
    assert!(missing_res.has_update);
    assert!(!missing_res.can_auto_install);
    assert!(missing_res.unavailable_reason.is_some());
  }

  #[tokio::test]
  async fn streaming_download_verification_passes_and_renames_to_exe() {
    let dir = make_temp_dir("ta-upd-ok");
    let chunks: Vec<Result<&'static [u8], &'static str>> =
      vec![Ok(b"MZ-fake-installer-part1-"), Ok(b"part2-payload-bytes")];
    let combined = b"MZ-fake-installer-part1-part2-payload-bytes";
    let expected = sample_sha256(combined);

    let mut phases = Vec::new();
    let final_path = verify_and_finalize_stream(
      stream::iter(chunks),
      &dir,
      "TokenArena_0.34.0_x64-setup.exe",
      &expected,
      Some(combined.len() as u64),
      |ev| phases.push(ev.phase),
    )
    .await
    .unwrap();

    assert_eq!(final_path, dir.join("TokenArena_0.34.0_x64-setup.exe"));
    assert_eq!(std::fs::read(&final_path).unwrap(), combined);
    assert_eq!(
      verify_file_sha256_on_disk(&final_path, &expected).unwrap(),
      combined.len() as u64
    );
    std::fs::write(&final_path, b"tampered-after-rename").unwrap();
    assert!(verify_file_sha256_on_disk(&final_path, &expected).is_err());
    assert!(!dir.join("TokenArena_0.34.0_x64-setup.exe.part").exists());
    assert!(phases.contains(&"downloading".to_string()));
    assert!(phases.contains(&"verifying".to_string()));

    let _ = std::fs::remove_dir_all(dir);
  }

  #[tokio::test]
  async fn streaming_download_verification_fails_closed_and_deletes_part_file() {
    let dir = make_temp_dir("ta-upd-bad");
    let chunks: Vec<Result<&'static [u8], &'static str>> =
      vec![Ok(b"tampered-installer-bytes")];
    let wrong_hash = sample_sha256(b"expected-clean-installer-bytes");

    let res = verify_and_finalize_stream(
      stream::iter(chunks),
      &dir,
      "TokenArena_0.34.0_x64-setup.exe",
      &wrong_hash,
      Some(24),
      |_| {},
    )
    .await;

    assert!(res.is_err());
    assert!(!dir.join("TokenArena_0.34.0_x64-setup.exe.part").exists());
    assert!(!dir.join("TokenArena_0.34.0_x64-setup.exe").exists());

    let _ = std::fs::remove_dir_all(dir);
  }

  #[test]
  fn update_in_progress_guard_resets_on_drop_and_stays_locked_when_disarmed() {
    let flag = AtomicBool::new(false);
    {
      let _guard = UpdateInProgressGuard::acquire(&flag).unwrap();
      assert!(flag.load(Ordering::SeqCst));
      assert!(UpdateInProgressGuard::acquire(&flag).is_err());
    }
    assert!(!flag.load(Ordering::SeqCst));

    {
      let mut guard = UpdateInProgressGuard::acquire(&flag).unwrap();
      guard.disarm();
    }
    assert!(flag.load(Ordering::SeqCst));
  }

  #[tokio::test]
  async fn streaming_download_cleans_part_file_on_stream_error_and_stale_cleanup_works() {
    let dir = make_temp_dir("ta-upd-err");
    std::fs::write(dir.join("stale.part"), b"old").unwrap();
    std::fs::write(dir.join("old-setup.exe"), b"old").unwrap();
    let stale_subdir = dir.join("run-1234-9999-0");
    std::fs::create_dir_all(&stale_subdir).unwrap();
    std::fs::write(stale_subdir.join("TokenArena_0.33.0_x64-setup.exe"), b"old-exe").unwrap();
    clean_stale_update_dir(&dir).unwrap();
    assert!(!dir.join("stale.part").exists());
    assert!(!dir.join("old-setup.exe").exists());
    assert!(!stale_subdir.exists());

    let run_a = create_run_staging_dir(&dir).unwrap();
    let run_b = create_run_staging_dir(&dir).unwrap();
    assert_ne!(run_a, run_b);
    assert!(run_a.is_dir());
    assert!(run_b.is_dir());

    // Overwriting an existing target .exe at final_path succeeds cleanly.
    let existing_target = run_a.join("TokenArena_0.34.0_x64-setup.exe");
    std::fs::write(&existing_target, b"stale-payload").unwrap();
    let fresh_payload = b"fresh-verified-installer";
    let fresh_hash = sample_sha256(fresh_payload);
    let fresh_chunks: Vec<Result<&'static [u8], &'static str>> = vec![Ok(fresh_payload)];
    let overwritten = verify_and_finalize_stream(
      stream::iter(fresh_chunks),
      &run_a,
      "TokenArena_0.34.0_x64-setup.exe",
      &fresh_hash,
      Some(fresh_payload.len() as u64),
      |_| {},
    )
    .await
    .unwrap();
    assert_eq!(overwritten, existing_target);
    assert_eq!(std::fs::read(&overwritten).unwrap(), fresh_payload);

    let chunks: Vec<Result<&'static [u8], &'static str>> =
      vec![Ok(b"partial-data"), Err("connection reset")];
    let expected = sample_sha256(b"partial-data");

    let res = verify_and_finalize_stream(
      stream::iter(chunks),
      &run_b,
      "TokenArena_0.34.0_x64-setup.exe",
      &expected,
      Some(100),
      |_| {},
    )
    .await;

    assert!(res.is_err());
    assert!(!run_b.join("TokenArena_0.34.0_x64-setup.exe.part").exists());
    assert!(!run_b.join("TokenArena_0.34.0_x64-setup.exe").exists());

    let _ = std::fs::remove_dir_all(dir);
  }

  #[test]
  fn deserializes_realistic_github_latest_release_json() {
    let digest = "a".repeat(64);
    let raw_json = serde_json::json!({
      "tag_name": "v0.34.0",
      "html_url": "https://github.com/GuJi08233/TokenArena/releases/tag/v0.34.0",
      "draft": false,
      "prerelease": false,
      "published_at": "2026-12-07T08:00:00Z",
      "body": "## What's Changed\n- Built-in desktop updater",
      "assets": [
        {
          "name": "TokenArena_0.34.0_x64-setup.exe",
          "browser_download_url": "https://github.com/GuJi08233/TokenArena/releases/download/v0.34.0/TokenArena_0.34.0_x64-setup.exe",
          "size": 45_712_345_u64,
          "digest": format!("sha256:{digest}")
        },
        {
          "name": "TokenArena_0.34.0_x64-setup.exe.sha256",
          "browser_download_url": "https://github.com/GuJi08233/TokenArena/releases/download/v0.34.0/TokenArena_0.34.0_x64-setup.exe.sha256",
          "size": 98_u64,
          "digest": serde_json::Value::Null
        }
      ]
    })
    .to_string();

    let parsed: GitHubRelease = serde_json::from_str(&raw_json).unwrap();
    let result = evaluate_release("0.33.1", &parsed).unwrap();
    assert!(result.has_update);
    assert_eq!(result.can_auto_install, cfg!(windows));
    assert_eq!(result.current_version, "0.33.1");
    assert_eq!(result.latest_version, "0.34.0");
    assert_eq!(
      result.installer_name.as_deref(),
      Some("TokenArena_0.34.0_x64-setup.exe")
    );
    assert_eq!(result.expected_sha256.as_deref(), Some(digest.as_str()));
    assert!(result.checksum_url.is_some());
    assert_eq!(result.unavailable_reason.is_none(), cfg!(windows));
  }
}
