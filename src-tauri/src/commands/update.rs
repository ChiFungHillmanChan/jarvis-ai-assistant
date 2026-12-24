//! App updates: check, download with progress, install.
//!
//! The updater plugin keeps a download in memory only, so quitting JARVIS
//! without restarting threw the update away and every launch fetched the whole
//! release again before the toast could appear. A finished download is now
//! also kept on disk (one file, in the app's cache folder) and used on the next
//! launch, after its signature is checked again against the release that the
//! update manifest announces. Any copy that fails that check is deleted and the
//! update is downloaded afresh.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_updater::{Update, UpdaterExt};

const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
// Without this a download that stalls (sleep, a dropped Wi-Fi) never fails, so
// it never retries either.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const CACHE_FOLDER: &str = "updates";
/// How often progress is reported while downloading, at most.
const PROGRESS_STEP: u64 = 256 * 1024;

struct Pending {
    update: Update,
    bytes: Option<Arc<Vec<u8>>>,
}

static PENDING: Mutex<Option<Pending>> = Mutex::new(None);

fn pending() -> std::sync::MutexGuard<'static, Option<Pending>> {
    PENDING.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    downloaded: u64,
    total: Option<u64>,
}

/// The newer version on offer, if any. Also clears saved downloads that are
/// no longer needed: all of them when JARVIS is up to date, the others when a
/// newer version is announced.
#[tauri::command]
pub async fn update_check<R: Runtime>(app: AppHandle<R>) -> Result<Option<String>, String> {
    let updater = app.updater_builder().timeout(CHECK_TIMEOUT).build().map_err(|e| e.to_string())?;
    let found = updater.check().await.map_err(|e| e.to_string());
    match &found {
        Ok(Some(update)) => log::info!(target: crate::diagnostics::LIFECYCLE, "update check: version {} is on offer", update.version),
        Ok(None) => log::info!(target: crate::diagnostics::LIFECYCLE, "update check: up to date"),
        // The updater's own account of its release endpoint or package.
        Err(e) => log::warn!("update check failed: {e}"),
    }
    let found = found?;
    let folder = cache_folder(&app);
    match found {
        None => {
            if let Some(folder) = folder {
                remove_saved(&folder, None);
            }
            *pending() = None;
            Ok(None)
        }
        Some(mut update) => {
            update.timeout = Some(DOWNLOAD_TIMEOUT);
            let version = update.version.clone();
            if let Some(folder) = folder {
                remove_saved(&folder, saved_name(&version).as_deref());
            }
            *pending() = Some(Pending { update, bytes: None });
            Ok(Some(version))
        }
    }
}

/// Gets the update found by `update_check` ready to install: from the saved
/// copy when it still matches the release, else from the network, reporting
/// progress on `progress`.
#[tauri::command]
pub async fn update_download<R: Runtime>(app: AppHandle<R>, progress: Channel<DownloadProgress>) -> Result<(), String> {
    let update = pending().as_ref().map(|p| p.update.clone()).ok_or("no update to download")?;
    let saved = cache_folder(&app).zip(saved_name(&update.version)).map(|(folder, name)| folder.join(name));

    if let (Some(path), Some(pubkey)) = (saved.as_deref(), pubkey(&app)) {
        if let Some(bytes) = read_saved(path, &update.signature, &pubkey) {
            let size = bytes.len() as u64;
            let _ = progress.send(DownloadProgress { downloaded: size, total: Some(size) });
            keep(&update.version, bytes);
            return Ok(());
        }
    }

    let mut downloaded = 0u64;
    let mut reported = 0u64;
    let bytes = Box::pin(update.download(
        |chunk, total| {
            downloaded += chunk as u64;
            if downloaded - reported >= PROGRESS_STEP || Some(downloaded) == total {
                reported = downloaded;
                let _ = progress.send(DownloadProgress { downloaded, total });
            }
        },
        || {},
    ))
    .await
    .map_err(|e| e.to_string())?;

    // The plugin checked the signature before returning the bytes. Saving is a
    // convenience: if it fails, this launch still installs from memory.
    if let Some(path) = saved.as_deref() {
        if let Err(why) = save(path, &bytes) {
            log::warn!("update: could not keep the download for the next launch: {why}");
        }
    }
    keep(&update.version, bytes);
    Ok(())
}

/// Installs the downloaded update. The caller relaunches.
#[tauri::command]
pub async fn update_install<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    let (update, bytes) = {
        let guard = pending();
        let pending = guard.as_ref().ok_or("no update to install")?;
        (pending.update.clone(), pending.bytes.clone().ok_or("the update has not been downloaded")?)
    };
    tauri::async_runtime::spawn_blocking(move || update.install(bytes.as_slice()))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    // Installed: the saved copy has done its job.
    if let Some(folder) = cache_folder(&app) {
        remove_saved(&folder, None);
    }
    Ok(())
}

fn keep(version: &str, bytes: Vec<u8>) {
    if let Some(pending) = pending().as_mut().filter(|p| p.update.version == version) {
        pending.bytes = Some(Arc::new(bytes));
    }
}

fn cache_folder<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path().app_cache_dir().ok().map(|dir| dir.join(CACHE_FOLDER))
}

/// The release key from tauri.conf.json. Without it a saved copy cannot be
/// checked, so it is not used and the update downloads as before.
fn pubkey<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|updater| updater.get("pubkey"))
        .and_then(|key| key.as_str())
        .map(str::to_string)
}

/// The file a downloaded version is kept in. None for a version string that is
/// not a plain version, so the manifest can never name a path.
pub(crate) fn saved_name(version: &str) -> Option<String> {
    let plain = !version.is_empty() && version.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'));
    (plain && !version.starts_with('.')).then(|| format!("JARVIS-{version}.app.tar.gz"))
}

/// The saved copy, if it exists and carries the release's signature. A copy
/// that does not is deleted.
pub(crate) fn read_saved(path: &Path, signature: &str, pubkey: &str) -> Option<Vec<u8>> {
    let bytes = std::fs::read(path).ok()?;
    if verify(&bytes, signature, pubkey) {
        return Some(bytes);
    }
    log::warn!("update: the saved download does not match the release; downloading again");
    let _ = std::fs::remove_file(path);
    None
}

/// The same check the updater plugin makes after a download: a minisign
/// signature, both it and the key base64-encoded as in the update manifest and
/// tauri.conf.json.
pub(crate) fn verify(bytes: &[u8], signature: &str, pubkey: &str) -> bool {
    let decode = |text: &str| {
        base64::engine::general_purpose::STANDARD
            .decode(text)
            .ok()
            .and_then(|raw| String::from_utf8(raw).ok())
    };
    let (Some(key), Some(sig)) = (decode(pubkey), decode(signature)) else { return false };
    let (Ok(key), Ok(sig)) = (minisign_verify::PublicKey::decode(&key), minisign_verify::Signature::decode(&sig)) else {
        return false;
    };
    key.verify(bytes, &sig, true).is_ok()
}

/// Writes to a temporary name first, so a half-written file is never taken
/// for a finished download.
pub(crate) fn save(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(folder) = path.parent() {
        std::fs::create_dir_all(folder)?;
    }
    let partial = path.with_extension("partial");
    std::fs::write(&partial, bytes)?;
    std::fs::rename(&partial, path)
}

/// Deletes every file in `folder` except `keep`.
pub(crate) fn remove_saved(folder: &Path, keep: Option<&str>) {
    let Ok(entries) = std::fs::read_dir(folder) else { return };
    for entry in entries.flatten() {
        if keep.is_some_and(|name| entry.file_name() == name) {
            continue;
        }
        let _ = std::fs::remove_file(entry.path());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // A throwaway key made with `tauri signer generate` for these tests only
    // (not the release key), and its signature over DATA from `tauri signer
    // sign`. Both base64-encoded, as in tauri.conf.json and latest.json.
    const KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEJCRkU2NEM5RDBBRDk3RDQKUldUVWw2M1F5V1QrdTVWKzh5ZEFCNzlsZUF3K1UraHY3ZU1qWGpaa3hEdEl0ZlNuTkFic1QxK0cK";
    const SIG: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUVWw2M1F5V1QrdXhsT0hmQ1gwYjhFNVAvYlFmWFRNcnFWL2RvSCtVRVVXQndpbG1wVWNrbnRYVDVBYzl4dUVmdm5SMzBOVWdDUDUzaTRncTBldG5sYm93eU1VTlA4V3drPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2MzE0MDc2CWZpbGU6ZGF0YQpRbmN4M0wyMzU3MFdFS3NnU2pPdUdOWllnZUlvVEN6OGprNnlBc09tcG9NbW11YmlsZnZVMkk3OG4zUVhqdVpRa290YlJSdU12eU04bXdMV29lNGpBUT09Cg==";
    const DATA: &[u8] = b"jarvis update";
    // The release key, so a test can show a copy signed by another key is refused.
    const RELEASE_KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEJENDc1MEE2RkFERjE0MTMKUldRVEZOLzZwbEJIdmJObzFNTnlxVlNxT2xGWU5ieUt0L2YrQURRN2VRaitsTS9ZUzJ3b0FpSWMK";

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("jarvis-update-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn a_signed_download_verifies_and_anything_else_does_not() {
        assert!(verify(DATA, SIG, KEY));
        assert!(!verify(b"jarvis updatf", SIG, KEY), "changed bytes");
        assert!(!verify(DATA, "not base64", KEY), "unreadable signature");
        assert!(!verify(DATA, SIG, "not base64"), "unreadable key");
        assert!(!verify(DATA, SIG, RELEASE_KEY), "signed by another key");
    }

    #[test]
    fn a_saved_copy_is_used_only_while_it_matches_the_release() {
        let dir = folder("saved");
        let path = dir.join(saved_name("0.5.18").unwrap());
        save(&path, DATA).unwrap();
        assert_eq!(read_saved(&path, SIG, KEY).as_deref(), Some(DATA));
        assert!(path.exists(), "a good copy is kept");

        save(&path, b"tampered").unwrap();
        assert_eq!(read_saved(&path, SIG, KEY), None);
        assert!(!path.exists(), "a bad copy is deleted so the next launch downloads again");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn saving_leaves_no_partial_file() {
        let dir = folder("partial");
        let path = dir.join(saved_name("0.5.18").unwrap());
        save(&path, DATA).unwrap();
        let names: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(names, vec![std::ffi::OsString::from("JARVIS-0.5.18.app.tar.gz")]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_the_announced_version_is_kept() {
        let dir = folder("cleanup");
        save(&dir.join(saved_name("0.5.17").unwrap()), DATA).unwrap();
        save(&dir.join(saved_name("0.5.18").unwrap()), DATA).unwrap();
        remove_saved(&dir, saved_name("0.5.18").as_deref());
        let names: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(names, vec![std::ffi::OsString::from("JARVIS-0.5.18.app.tar.gz")]);
        remove_saved(&dir, None);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0, "up to date: nothing kept");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_version_from_the_manifest_can_never_name_a_path() {
        assert_eq!(saved_name("0.5.18").as_deref(), Some("JARVIS-0.5.18.app.tar.gz"));
        assert_eq!(saved_name("1.0.0-beta.1+build.7").as_deref(), Some("JARVIS-1.0.0-beta.1+build.7.app.tar.gz"));
        for bad in ["", "../0.5.18", "0.5/18", "..", ".hidden", "0.5.18 ", "0.5.18\0"] {
            assert_eq!(saved_name(bad), None, "{bad:?}");
        }
    }
}
