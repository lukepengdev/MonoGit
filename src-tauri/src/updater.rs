use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::{watch, Mutex};

use crate::i18n::{pick, AppLocale};
use crate::tray;

pub const GITHUB_RELEASES_API: &str = "https://api.github.com/repos/lukepengdev/MonoGit/releases/latest";
pub const GITHUB_RELEASES_PAGE: &str = "https://github.com/lukepengdev/MonoGit/releases";
pub const UPDATE_PROGRESS_EVENT: &str = "monogit://update-progress";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateReleaseNotes {
    pub added: Vec<String>,
    pub improved: Vec<String>,
    pub fixed: Vec<String>,
    pub raw: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub available: bool,
    pub current_version: String,
    pub latest_version: String,
    pub published_at: Option<String>,
    pub release_url: String,
    pub download_url: Option<String>,
    pub asset_name: Option<String>,
    pub asset_size: Option<u64>,
    pub mode: String,
    pub notes: UpdateReleaseNotes,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
    pub phase: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInstallResult {
    pub mode: String,
    pub relaunched: bool,
    pub opened_installer_path: Option<String>,
}

#[derive(Default)]
struct UpdateSession {
    plugin_update: Option<Update>,
    plugin_bytes: Option<Vec<u8>>,
    download_url: Option<String>,
    asset_name: Option<String>,
    asset_size: Option<u64>,
    downloaded_dmg_path: Option<PathBuf>,
}

pub struct UpdateManager {
    plugin_enabled: bool,
    session: Mutex<UpdateSession>,
    cancelled: watch::Sender<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedSemver<'a> {
    core: [u64; 3],
    pre: Option<&'a str>,
}

fn parse_semver(raw: &str) -> Option<ParsedSemver<'_>> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    if trimmed.is_empty() {
        return None;
    }
    let without_build = trimmed.split('+').next()?.trim();
    let (core_str, pre) = match without_build.split_once('-') {
        Some((c, p)) if !p.is_empty() => (c, Some(p)),
        Some((c, _)) => (c, None),
        None => (without_build, None),
    };
    let mut parts = core_str.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(ParsedSemver {
        core: [major, minor, patch],
        pre,
    })
}

fn compare_prerelease(a: Option<&str>, b: Option<&str>) -> Ordering {
    match (a, b) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(pa), Some(pb)) => {
            let mut ia = pa.split('.');
            let mut ib = pb.split('.');
            loop {
                match (ia.next(), ib.next()) {
                    (None, None) => return Ordering::Equal,
                    (None, Some(_)) => return Ordering::Less,
                    (Some(_), None) => return Ordering::Greater,
                    (Some(sa), Some(sb)) => {
                        let ord = match (sa.parse::<u64>(), sb.parse::<u64>()) {
                            (Ok(na), Ok(nb)) => na.cmp(&nb),
                            (Ok(_), Err(_)) => Ordering::Less,
                            (Err(_), Ok(_)) => Ordering::Greater,
                            (Err(_), Err(_)) => sa.cmp(sb),
                        };
                        if ord != Ordering::Equal {
                            return ord;
                        }
                    }
                }
            }
        }
    }
}

/// 判断 `latest` 是否严格高于当前语义化版本 `current`。
pub fn is_newer_semver(current: &str, latest: &str) -> bool {
    let (Some(cur), Some(lat)) = (parse_semver(current), parse_semver(latest)) else {
        return false;
    };
    match lat.core.cmp(&cur.core) {
        Ordering::Greater => true,
        Ordering::Less => false,
        Ordering::Equal => compare_prerelease(lat.pre, cur.pre) == Ordering::Greater,
    }
}

/// 解析 GitHub Release / CHANGELOG 中的「新增 / 优化 / 修复」双语分类条目。
pub fn parse_release_notes_sections(markdown: &str) -> UpdateReleaseNotes {
    #[derive(Clone, Copy)]
    enum Section {
        Added,
        Improved,
        Fixed,
    }

    let mut notes = UpdateReleaseNotes {
        raw: markdown.trim().to_string(),
        ..Default::default()
    };
    let mut current: Option<Section> = None;

    for raw_line in markdown.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let heading_probe = trimmed
            .trim_start_matches('#')
            .trim()
            .trim_matches('*')
            .trim_end_matches(':')
            .trim_end_matches('：')
            .trim();
        let lower = heading_probe.to_ascii_lowercase();
        let is_heading = trimmed.starts_with('#') || trimmed.ends_with(':') || trimmed.ends_with('：');
        if is_heading {
            if heading_probe.contains("新增")
                || lower == "added"
                || lower == "features"
                || lower.starts_with("added ")
                || lower.starts_with("new ")
            {
                current = Some(Section::Added);
                continue;
            }
            if heading_probe.contains("优化")
                || heading_probe.contains("改进")
                || lower == "improved"
                || lower == "changed"
                || lower == "enhancements"
            {
                current = Some(Section::Improved);
                continue;
            }
            if heading_probe.contains("修复")
                || lower == "fixed"
                || lower == "fixes"
                || lower.starts_with("bug")
            {
                current = Some(Section::Fixed);
                continue;
            }
            current = None;
            continue;
        }

        let item = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
            .or_else(|| trimmed.strip_prefix("+ "));
        if let (Some(sec), Some(text)) = (current, item) {
            let clean = text.trim();
            if clean.is_empty() {
                continue;
            }
            match sec {
                Section::Added => notes.added.push(clean.to_string()),
                Section::Improved => notes.improved.push(clean.to_string()),
                Section::Fixed => notes.fixed.push(clean.to_string()),
            }
        }
    }

    notes
}

fn is_safe_https_url(url: &str) -> bool {
    url.starts_with("https://") && !url.chars().any(char::is_control)
}

pub fn pick_dmg_asset(assets: &[serde_json::Value]) -> Option<(String, String, Option<u64>)> {
    let mut best: Option<(i32, String, String, Option<u64>)> = None;
    let is_arm = cfg!(target_arch = "aarch64");

    for asset in assets {
        let Some(name) = asset.get("name").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(url) = asset.get("browser_download_url").and_then(|v| v.as_str()) else {
            continue;
        };
        if !is_safe_https_url(url) {
            continue;
        }
        let lower = name.to_ascii_lowercase();
        if !lower.ends_with(".dmg") {
            continue;
        }
        let size = asset.get("size").and_then(|v| v.as_u64());
        let score = if lower.contains("universal") {
            2
        } else if is_arm {
            if lower.contains("aarch64") || lower.contains("arm64") {
                3
            } else if lower.contains("x64") || lower.contains("x86_64") {
                0
            } else {
                1
            }
        } else if lower.contains("x64") || lower.contains("x86_64") {
            3
        } else if lower.contains("aarch64") || lower.contains("arm64") {
            0
        } else {
            1
        };

        if score > 0 && best.as_ref().is_none_or(|b| score > b.0) {
            best = Some((score, name.to_string(), url.to_string(), size));
        }
    }

    best.map(|(_, name, url, size)| (name, url, size))
}

fn sanitize_asset_filename(raw: &str) -> String {
    let file = Path::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("MonoGit-update.dmg");
    let cleaned: String = file
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect();
    if cleaned.is_empty() || !cleaned.to_ascii_lowercase().ends_with(".dmg") {
        "MonoGit-update.dmg".to_string()
    } else {
        cleaned
    }
}

fn compute_percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
    let tot = total.filter(|&v| v > 0)?;
    let pct = ((downloaded.saturating_mul(100)) / tot).min(100);
    Some(pct as u8)
}

impl UpdateManager {
    pub fn new(plugin_enabled: bool) -> Self {
        Self {
            plugin_enabled,
            session: Mutex::new(UpdateSession::default()),
            cancelled: watch::Sender::new(false),
        }
    }

    pub async fn check_update(
        &self,
        app: &AppHandle,
        current_version: &str,
        locale: AppLocale,
    ) -> Result<UpdateCheckResult, String> {
        let cur_clean = current_version.trim().trim_start_matches(['v', 'V']).to_string();

        if self.plugin_enabled {
            let updater = app
                .updater_builder()
                .timeout(Duration::from_secs(20))
                .build()
                .map_err(|err| err.to_string())?;
            let found = updater.check().await.map_err(|err| format!("{err}"))?;
            let mut guard = self.session.lock().await;
            *guard = UpdateSession::default();
            return match found {
                Some(mut upd) => {
                    if upd.download_url.scheme() != "https" {
                        return Err(pick(locale, "更新包地址必须使用 HTTPS", "Update URL must use HTTPS").to_string());
                    }
                    upd.timeout = Some(Duration::from_secs(600));
                    let latest = upd.version.trim().trim_start_matches(['v', 'V']).to_string();
                    let body = upd.body.clone().unwrap_or_default();
                    let published_at = upd.date.map(|d| d.to_string());
                    let download_url = upd.download_url.to_string();
                    guard.plugin_update = Some(upd);
                    Ok(UpdateCheckResult {
                        available: true,
                        current_version: cur_clean,
                        latest_version: latest,
                        published_at,
                        release_url: GITHUB_RELEASES_PAGE.to_string(),
                        download_url: Some(download_url),
                        asset_name: None,
                        asset_size: None,
                        mode: "plugin".to_string(),
                        notes: parse_release_notes_sections(&body),
                    })
                }
                None => Ok(UpdateCheckResult {
                    available: false,
                    current_version: cur_clean.clone(),
                    latest_version: cur_clean,
                    published_at: None,
                    release_url: GITHUB_RELEASES_PAGE.to_string(),
                    download_url: None,
                    asset_name: None,
                    asset_size: None,
                    mode: "plugin".to_string(),
                    notes: UpdateReleaseNotes::default(),
                }),
            };
        }

        let user_agent = format!("MonoGit/{cur_clean}");
        let output = tokio::process::Command::new("curl")
            .args([
                "-fsSL",
                "--proto",
                "=https",
                "--connect-timeout",
                "10",
                "--max-time",
                "20",
                "-H",
                "Accept: application/vnd.github+json",
                "-H",
                &format!("User-Agent: {user_agent}"),
                "--",
                GITHUB_RELEASES_API,
            ])
            .stdin(Stdio::null())
            .output()
            .await
            .map_err(|err| match locale {
                AppLocale::ZhCn => format!("调用 curl 检测更新失败：{err}"),
                AppLocale::En => format!("Failed to invoke curl for update check: {err}"),
            })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(match locale {
                AppLocale::ZhCn => {
                    if stderr.is_empty() {
                        "无法连接 GitHub Releases 检查更新".to_string()
                    } else {
                        format!("检查更新失败：{stderr}")
                    }
                }
                AppLocale::En => {
                    if stderr.is_empty() {
                        "Unable to reach GitHub Releases to check for updates".to_string()
                    } else {
                        format!("Update check failed: {stderr}")
                    }
                }
            });
        }

        let json: serde_json::Value =
            serde_json::from_slice(&output.stdout).map_err(|err| match locale {
                AppLocale::ZhCn => format!("解析 GitHub 发布元数据失败：{err}"),
                AppLocale::En => format!("Failed to parse GitHub release metadata: {err}"),
            })?;

        let raw_tag = json
            .get("tag_name")
            .and_then(|v| v.as_str())
            .unwrap_or(&cur_clean);
        let latest = raw_tag.trim().trim_start_matches(['v', 'V']).to_string();
        let body = json.get("body").and_then(|v| v.as_str()).unwrap_or("");
        let published_at = json
            .get("published_at")
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned);
        let release_url = json
            .get("html_url")
            .and_then(|v| v.as_str())
            .filter(|url| is_safe_https_url(url))
            .unwrap_or(GITHUB_RELEASES_PAGE)
            .to_string();
        let assets = json
            .get("assets")
            .and_then(|v| v.as_array())
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let picked = pick_dmg_asset(assets);

        let available = is_newer_semver(&cur_clean, &latest);
        let (asset_name, download_url, asset_size) = match picked {
            Some((name, url, size)) => (Some(name), Some(url), size),
            None => (None, None, None),
        };

        let mut guard = self.session.lock().await;
        *guard = UpdateSession {
            plugin_update: None,
            plugin_bytes: None,
            download_url: download_url.clone(),
            asset_name: asset_name.clone(),
            asset_size,
            downloaded_dmg_path: None,
        };

        Ok(UpdateCheckResult {
            available,
            current_version: cur_clean,
            latest_version: latest,
            published_at,
            release_url,
            download_url,
            asset_name,
            asset_size,
            mode: "github-dmg".to_string(),
            notes: parse_release_notes_sections(body),
        })
    }

    pub async fn download_update(
        &self,
        app: &AppHandle,
        locale: AppLocale,
    ) -> Result<UpdateDownloadProgress, String> {
        self.cancelled.send_replace(false);

        let (plugin_upd, download_url, asset_name, asset_size) = {
            let mut guard = self.session.lock().await;
            guard.plugin_bytes = None;
            guard.downloaded_dmg_path = None;
            (
                guard.plugin_update.clone(),
                guard.download_url.clone(),
                guard.asset_name.clone(),
                guard.asset_size,
            )
        };

        if let Some(upd) = plugin_upd {
            let mut cancelled = self.cancelled.subscribe();
            let downloaded = AtomicU64::new(0);
            let mut last_emit = Instant::now();
            let download = upd.download(
                |chunk_len, total_len| {
                    let cur = downloaded.fetch_add(chunk_len as u64, AtomicOrdering::Relaxed)
                        + chunk_len as u64;
                    if last_emit.elapsed() >= Duration::from_millis(120) {
                        last_emit = Instant::now();
                        let _ = app.emit(
                            UPDATE_PROGRESS_EVENT,
                            UpdateDownloadProgress {
                                downloaded_bytes: cur,
                                total_bytes: total_len,
                                percent: compute_percent(cur, total_len),
                                phase: "downloading".to_string(),
                            },
                        );
                    }
                },
                || {
                    let cur = downloaded.load(AtomicOrdering::Relaxed);
                    let _ = app.emit(
                        UPDATE_PROGRESS_EVENT,
                        UpdateDownloadProgress {
                            downloaded_bytes: cur,
                            total_bytes: Some(cur),
                            percent: Some(100),
                            phase: "verifying".to_string(),
                        },
                    );
                },
            );
            let bytes = tokio::select! {
                _ = cancelled.wait_for(|flag| *flag) => {
                    let evt = UpdateDownloadProgress {
                        downloaded_bytes: 0,
                        total_bytes: None,
                        percent: None,
                        phase: "cancelled".to_string(),
                    };
                    let _ = app.emit(UPDATE_PROGRESS_EVENT, evt.clone());
                    return Ok(evt);
                }
                result = download => result.map_err(|err| err.to_string())?,
            };

            let total_len = bytes.len() as u64;
            {
                let mut guard = self.session.lock().await;
                guard.plugin_bytes = Some(bytes);
            }

            let ready_evt = UpdateDownloadProgress {
                downloaded_bytes: total_len,
                total_bytes: Some(total_len),
                percent: Some(100),
                phase: "ready".to_string(),
            };
            let _ = app.emit(UPDATE_PROGRESS_EVENT, ready_evt.clone());
            return Ok(ready_evt);
        }

        let Some(url) = download_url else {
            return Err(pick(
                locale,
                "当前版本未附带可直接下载的 DMG 安装包，请前往 GitHub Releases 手动下载",
                "No direct DMG installer asset found for this release; download via GitHub Releases",
            )
            .to_string());
        };

        let cache_dir = app
            .path()
            .app_cache_dir()
            .map_err(|err| format!("Failed to resolve cache directory: {err}"))?;
        let updates_dir = cache_dir.join("updates");
        tokio::fs::create_dir_all(&updates_dir)
            .await
            .map_err(|err| format!("Failed to prepare updates directory: {err}"))?;

        let safe_name = sanitize_asset_filename(asset_name.as_deref().unwrap_or("MonoGit.dmg"));
        let part_path = updates_dir.join(format!("{safe_name}.part"));
        let final_path = updates_dir.join(safe_name);
        let _ = tokio::fs::remove_file(&part_path).await;

        let mut child = tokio::process::Command::new("curl")
            .args([
                "-fsSL",
                "--proto",
                "=https",
                "--connect-timeout",
                "15",
                "--max-time",
                "600",
                "-H",
                "User-Agent: MonoGit-Updater",
                "-o",
            ])
            .arg(&part_path)
            .arg("--")
            .arg(&url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|err| match locale {
                AppLocale::ZhCn => format!("启动下载进程失败：{err}"),
                AppLocale::En => format!("Failed to spawn update downloader: {err}"),
            })?;

        let _ = app.emit(
            UPDATE_PROGRESS_EVENT,
            UpdateDownloadProgress {
                downloaded_bytes: 0,
                total_bytes: asset_size,
                percent: compute_percent(0, asset_size),
                phase: "downloading".to_string(),
            },
        );

        loop {
            if *self.cancelled.borrow() {
                let _ = child.kill().await;
                let _ = tokio::fs::remove_file(&part_path).await;
                let cancelled_evt = UpdateDownloadProgress {
                    downloaded_bytes: 0,
                    total_bytes: asset_size,
                    percent: None,
                    phase: "cancelled".to_string(),
                };
                let _ = app.emit(UPDATE_PROGRESS_EVENT, cancelled_evt.clone());
                return Ok(cancelled_evt);
            }

            if let Some(status) = child
                .try_wait()
                .map_err(|err| format!("Failed to poll downloader: {err}"))?
            {
                if !status.success() {
                    let mut err_buf = String::new();
                    if let Some(mut stderr) = child.stderr.take() {
                        use tokio::io::AsyncReadExt;
                        let _ = stderr.read_to_string(&mut err_buf).await;
                    }
                    let _ = tokio::fs::remove_file(&part_path).await;
                    let detail = err_buf.trim();
                    return Err(match locale {
                        AppLocale::ZhCn => {
                            if detail.is_empty() {
                                "下载安装包失败，请检查网络连接".to_string()
                            } else {
                                format!("下载安装包失败：{detail}")
                            }
                        }
                        AppLocale::En => {
                            if detail.is_empty() {
                                "Installer download failed; check network connection".to_string()
                            } else {
                                format!("Installer download failed: {detail}")
                            }
                        }
                    });
                }
                break;
            }

            if let Ok(meta) = tokio::fs::metadata(&part_path).await {
                let downloaded = meta.len();
                let _ = app.emit(
                    UPDATE_PROGRESS_EVENT,
                    UpdateDownloadProgress {
                        downloaded_bytes: downloaded,
                        total_bytes: asset_size,
                        percent: compute_percent(downloaded, asset_size),
                        phase: "downloading".to_string(),
                    },
                );
            }

            tokio::time::sleep(Duration::from_millis(180)).await;
        }

        let meta = tokio::fs::metadata(&part_path)
            .await
            .map_err(|err| format!("Downloaded installer file is missing: {err}"))?;
        let final_bytes = meta.len();
        if final_bytes == 0 || asset_size.is_some_and(|size| final_bytes != size) {
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(pick(
                locale,
                "下载的安装包大小异常，请前往 GitHub Releases 获取",
                "Installer size mismatch; please download from GitHub Releases",
            )
            .to_string());
        }

        let _ = app.emit(
            UPDATE_PROGRESS_EVENT,
            UpdateDownloadProgress {
                downloaded_bytes: final_bytes,
                total_bytes: Some(final_bytes),
                percent: Some(100),
                phase: "verifying".to_string(),
            },
        );

        tokio::fs::rename(&part_path, &final_path)
            .await
            .map_err(|err| format!("Failed to finalize downloaded installer: {err}"))?;

        {
            let mut guard = self.session.lock().await;
            guard.downloaded_dmg_path = Some(final_path);
        }

        let ready_evt = UpdateDownloadProgress {
            downloaded_bytes: final_bytes,
            total_bytes: Some(final_bytes),
            percent: Some(100),
            phase: "ready".to_string(),
        };
        let _ = app.emit(UPDATE_PROGRESS_EVENT, ready_evt.clone());
        Ok(ready_evt)
    }

    pub fn cancel_download(&self) {
        self.cancelled.send_replace(true);
    }

    pub async fn install_and_relaunch(
        &self,
        app: &AppHandle,
        locale: AppLocale,
    ) -> Result<UpdateInstallResult, String> {
        let _ = app.emit_to(tray::MAIN_WINDOW_LABEL, tray::FLUSH_DRAFTS_EVENT, ());
        tokio::time::sleep(Duration::from_millis(250)).await;

        let (plugin_upd, plugin_bytes, dmg_path) = {
            let mut guard = self.session.lock().await;
            (
                guard.plugin_update.clone(),
                guard.plugin_bytes.take(),
                guard.downloaded_dmg_path.clone(),
            )
        };

        if let (Some(upd), Some(bytes)) = (plugin_upd, plugin_bytes) {
            tokio::task::spawn_blocking(move || upd.install(bytes))
                .await
                .map_err(|err| err.to_string())?
                .map_err(|err| err.to_string())?;
            app.request_restart();
            return Ok(UpdateInstallResult {
                mode: "plugin".to_string(),
                relaunched: true,
                opened_installer_path: None,
            });
        }

        if let Some(dmg) = dmg_path {
            if !dmg.exists() {
                return Err(pick(
                    locale,
                    "已下载的 DMG 安装包不存在，请重新下载",
                    "Downloaded DMG installer not found; please download again",
                )
                .to_string());
            }
            tokio::process::Command::new("open")
                .arg(&dmg)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|err| format!("Failed to open installer: {err}"))?;

            return Ok(UpdateInstallResult {
                mode: "github-dmg".to_string(),
                relaunched: false,
                opened_installer_path: Some(dmg.to_string_lossy().into_owned()),
            });
        }

        Err(pick(
            locale,
            "尚未完成更新包下载，请先下载更新",
            "Update package is not downloaded yet",
        )
        .to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_semver_tags_including_v_prefix_and_prereleases() {
        assert!(is_newer_semver("0.4.2", "v0.4.3"));
        assert!(is_newer_semver("0.4.2", "0.5.0"));
        assert!(is_newer_semver("0.4.2", "1.0.0"));
        assert!(is_newer_semver("0.4.3-beta.1", "0.4.3"));
        assert!(is_newer_semver("0.4.3-beta.1", "0.4.3-beta.2"));

        assert!(!is_newer_semver("0.4.2", "v0.4.2"));
        assert!(!is_newer_semver("0.4.2", "0.4.1"));
        assert!(!is_newer_semver("0.4.3", "0.4.3-rc.1"));
        assert!(!is_newer_semver("0.4.2", "invalid"));
    }

    #[test]
    fn selects_universal_dmg_but_never_the_wrong_architecture() {
        let wrong_arch = if cfg!(target_arch = "aarch64") { "x64" } else { "arm64" };
        let assets = [
            serde_json::json!({
                "name": format!("MonoGit_{wrong_arch}.dmg"),
                "browser_download_url": "https://example.com/wrong.dmg"
            }),
            serde_json::json!({
                "name": "MonoGit_universal.dmg",
                "browser_download_url": "https://example.com/universal.dmg"
            }),
        ];
        assert!(pick_dmg_asset(&assets[..1]).is_none());
        assert_eq!(pick_dmg_asset(&assets).unwrap().0, "MonoGit_universal.dmg");
    }

    #[test]
    fn parses_bilingual_release_notes_and_prefers_arch_dmg() {
        let md = r#"
### 新增
- 交互式变基编排弹窗（支持 Pick / Reword / Squash / Fixup / Drop）
- 拖放文件夹导入仓库与 `monogit .` 命令行工具

### 优化
- Worktree 合入主分支与收口清理流程

### Fixes
- Fix updater cache directory edge case
"#;
        let parsed = parse_release_notes_sections(md);
        assert_eq!(parsed.added.len(), 2);
        assert_eq!(parsed.improved.len(), 1);
        assert_eq!(parsed.fixed.len(), 1);
        assert!(parsed.fixed[0].contains("updater cache"));

        let assets = vec![
            serde_json::json!({
                "name": "MonoGit_0.4.3_insecure.dmg",
                "browser_download_url": "http://example.com/insecure.dmg",
                "size": 3000
            }),
            serde_json::json!({
                "name": "MonoGit_0.4.3_file.dmg",
                "browser_download_url": "file:///tmp/evil.dmg",
                "size": 4000
            }),
            serde_json::json!({
                "name": "MonoGit_0.4.3_x64.dmg",
                "browser_download_url": "https://example.com/x64.dmg",
                "size": 1000
            }),
            serde_json::json!({
                "name": "MonoGit_0.4.3_aarch64.dmg",
                "browser_download_url": "https://example.com/aarch64.dmg",
                "size": 2000
            }),
            serde_json::json!({
                "name": "checksums.txt",
                "browser_download_url": "https://example.com/checksums.txt",
                "size": 100
            }),
        ];
        let picked = pick_dmg_asset(&assets).unwrap();
        assert!(picked.0.ends_with(".dmg"));
        assert!(picked.1.starts_with("https://"));
        assert!(!picked.0.contains("insecure") && !picked.0.contains("file"));
        if cfg!(target_arch = "aarch64") {
            assert_eq!(picked.0, "MonoGit_0.4.3_aarch64.dmg");
            assert_eq!(picked.2, Some(2000));
        }
    }
}
