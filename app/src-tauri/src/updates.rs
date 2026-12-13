//! Only standalone installers participate. An unpackaged executable (including
//! the one in the Microsoft Store MSIX) has no Tauri installer type.
use std::sync::Mutex;
use std::time::Duration;
use tauri::utils::{config::BundleType, platform::bundle_type};
#[cfg(windows)]
use tauri::Manager;
use tauri::{AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::{is_shutting_down, lock_or_recover, shell_log, BENCHMARK_IDENTIFIER};

#[derive(Default)]
pub(crate) struct Pending(Mutex<Option<Update>>);

fn standalone(kind: Option<BundleType>) -> bool {
    matches!(
        kind,
        Some(
            BundleType::Msi
                | BundleType::Nsis
                | BundleType::App
                | BundleType::AppImage
                | BundleType::Deb
        )
    )
}

fn trusted_asset(version: &str, url: &str) -> bool {
    url.starts_with(&format!(
        "https://github.com/nazmiefearmutcu/FlowMap-Trade-Terminal/releases/download/v{version}/FlowMap_{version}_"
    ))
}

#[tauri::command]
pub(crate) async fn check_update(
    app: AppHandle,
    pending: State<'_, Pending>,
) -> Result<Option<String>, ()> {
    if app.config().identifier == BENCHMARK_IDENTIFIER || !standalone(bundle_type()) {
        return Ok(None);
    }
    let builder = app.updater_builder().timeout(Duration::from_secs(15));
    #[cfg(windows)]
    let builder = {
        let handle = app.clone();
        builder.on_before_exit(move || {
            // The Windows updater exits the process directly, skipping RunEvent::Exit.
            handle
                .state::<crate::ShutdownState>()
                .0
                .store(true, std::sync::atomic::Ordering::Relaxed);
            if let Some(child) = handle.try_state::<crate::SidecarState>() {
                crate::kill_sidecar(&child, crate::GRACEFUL_STOP);
            }
            crate::release_instance_lock(&handle);
            handle.cleanup_before_exit();
        })
    };
    let updater = builder.build().map_err(|_| ())?;
    let Some(mut update) = updater.check().await.map_err(|_| ())? else {
        return Ok(None);
    };
    if !trusted_asset(&update.version, update.download_url.as_str()) {
        return Err(());
    }
    update.timeout = Some(Duration::from_secs(1800));
    let version = update.version.clone();
    *lock_or_recover(&pending.0) = Some(update);
    Ok(Some(version))
}

#[tauri::command]
pub(crate) async fn install_update(
    app: AppHandle,
    pending: State<'_, Pending>,
    version: String,
) -> Result<(), ()> {
    // Never accept a URL, key or installer bytes from the webview. Consume the
    // checked offer once, and verify both package signature and signed version.
    let update = lock_or_recover(&pending.0).take().ok_or(())?;
    if update.version != version || is_shutting_down(&app) {
        return Err(());
    }
    let bytes = update.download(|_, _| {}, || {}).await.map_err(|_| {
        shell_log("Update download or signature verification failed");
    })?;
    if is_shutting_down(&app) {
        return Err(());
    }
    update
        .install(bytes)
        .map_err(|_| shell_log("Update installation failed"))?;
    app.restart()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unmanaged_binaries_and_store_do_not_self_update() {
        assert!(!standalone(None));
        for kind in [
            BundleType::Nsis,
            BundleType::Msi,
            BundleType::App,
            BundleType::Deb,
            BundleType::AppImage,
        ] {
            assert!(standalone(Some(kind)));
        }
    }

    #[test]
    fn only_accept_this_release_and_repository() {
        let url = "https://github.com/nazmiefearmutcu/FlowMap-Trade-Terminal/releases/download/v1.7.2/FlowMap_1.7.2_x64-setup.exe";
        assert!(trusted_asset("1.7.2", url));
        assert!(!trusted_asset("1.7.3", url));
        assert!(!trusted_asset(
            "1.7.2",
            &url.replace("github.com", "example.org")
        ));
    }
}
