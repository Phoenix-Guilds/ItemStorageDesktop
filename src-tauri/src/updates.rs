use crate::config::AppConfig;
use crate::github;
use crate::log_github_event as log_to_window;
use crate::sync::RESUME_NETWORK_GRACE_PERIOD;
use semver::Version;
use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};
use tokio::time::sleep;

const VERSION_CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

#[derive(Default)]
struct NotifiedVersions {
    application: Option<Version>,
    addon: Option<Version>,
}

pub fn start_version_monitor(handle: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        sleep(RESUME_NETWORK_GRACE_PERIOD).await;

        let mut notified = NotifiedVersions::default();
        check_for_new_versions(&handle, &mut notified).await;
        let mut last_check_at = SystemTime::now();
        let mut last_monitor_tick = last_check_at;

        loop {
            sleep(Duration::from_secs(15)).await;
            let mut now = SystemTime::now();
            if now
                .duration_since(last_monitor_tick)
                .unwrap_or_default()
                > Duration::from_secs(30)
            {
                log_to_window(
                    &handle,
                    "[RESUME] Возобновление после паузы; жду восстановления сети перед проверкой версий..."
                        .to_string(),
                );
                sleep(RESUME_NETWORK_GRACE_PERIOD).await;
                now = SystemTime::now();
            }
            last_monitor_tick = now;
            let time_since_check = now.duration_since(last_check_at).unwrap_or_default();
            if time_since_check >= VERSION_CHECK_INTERVAL {
                check_for_new_versions(&handle, &mut notified).await;
                last_check_at = SystemTime::now();
            }
        }
    });
}

async fn check_for_new_versions(handle: &tauri::AppHandle, notified: &mut NotifiedVersions) {
    log_to_window(
        handle,
        "[INFO] Проверка версий приложения и аддона...".to_string(),
    );
    check_application_version(handle, &mut notified.application).await;
    check_addon_version(handle, &mut notified.addon).await;
}

async fn check_application_version(handle: &tauri::AppHandle, last_notified: &mut Option<Version>) {
    let current = match Version::parse(env!("CARGO_PKG_VERSION")) {
        Ok(version) => version,
        Err(error) => {
            log_to_window(
                handle,
                format!("[WARN] Не удалось определить установленную версию приложения: {error}"),
            );
            return;
        }
    };
    let (tag, release_url) = match github::get_latest_release_version().await {
        Ok(release) => release,
        Err(error) => {
            log_to_window(
                handle,
                format!("[WARN] Не удалось проверить версию приложения на GitHub: {error}"),
            );
            return;
        }
    };
    let Some(latest) = parse_release_version(&tag) else {
        log_to_window(
            handle,
            format!("[WARN] GitHub вернул нераспознанную версию приложения: {tag}"),
        );
        return;
    };
    let update_available = latest > current;
    let (level, status) = if update_available {
        ("INFO", "Доступна новая версия приложения.")
    } else {
        ("OK", "Приложение актуально.")
    };
    log_to_window(
        handle,
        format!(
            "[{level}] Версия приложения на GitHub: {latest}; установлена: {current}. {status}"
        ),
    );

    if update_available {
        if last_notified.as_ref() != Some(&latest) {
            log_to_window(
                handle,
                format!(
                    "[UPDATE_LINK] Для приложения доступна новая версия {}|{}",
                    tag, release_url
                ),
            );
            *last_notified = Some(latest);
        }
    }
}

async fn check_addon_version(handle: &tauri::AppHandle, last_notified: &mut Option<Version>) {
    let config: AppConfig = confy::load("item-storage-manager", None).unwrap_or_default();
    if config.game_path.is_empty() {
        log_to_window(
            handle,
            "[INFO] Проверка версии аддона пропущена: путь к WoW не настроен.".to_string(),
        );
        return;
    }
    let toc_path = Path::new(&config.game_path)
        .join("Interface")
        .join("AddOns")
        .join("ItemStorageBrowser")
        .join("ItemStorageBrowser.toc");
    let toc_contents = match fs::read_to_string(&toc_path) {
        Ok(contents) => contents,
        Err(error) => {
            log_to_window(
                handle,
                format!("[INFO] Проверка версии аддона пропущена: не удалось прочитать ItemStorageBrowser.toc: {error}"),
            );
            return;
        }
    };
    let Some(current) = parse_toc_version(&toc_contents) else {
        log_to_window(
            handle,
            "[WARN] Не удалось прочитать текущую версию аддона из ItemStorageBrowser.toc."
                .to_string(),
        );
        return;
    };
    let (tag, release_url) = match github::get_latest_addon_release_version().await {
        Ok(release) => release,
        Err(error) => {
            log_to_window(
                handle,
                format!("[WARN] Не удалось проверить версию аддона на GitHub: {error}"),
            );
            return;
        }
    };
    let Some(latest) = parse_release_version(&tag) else {
        log_to_window(
            handle,
            format!("[WARN] GitHub вернул нераспознанную версию аддона: {tag}"),
        );
        return;
    };
    let update_available = latest > current;
    let (level, status) = if update_available {
        ("INFO", "Доступна новая версия аддона ItemStorageBrowser.")
    } else {
        ("OK", "Аддон ItemStorageBrowser актуален.")
    };
    log_to_window(
        handle,
        format!("[{level}] Версия аддона на GitHub: {latest}; установлена: {current}. {status}"),
    );

    if update_available {
        if last_notified.as_ref() != Some(&latest) {
            log_to_window(
                handle,
                format!(
                    "[UPDATE_LINK] Для аддона ItemStorageBrowser доступна новая версия {}|{}",
                    tag, release_url
                ),
            );
            *last_notified = Some(latest);
        }
    }
}

fn parse_toc_version(contents: &str) -> Option<Version> {
    contents.lines().find_map(|line| {
        line.trim()
            .strip_prefix("## Version:")
            .and_then(parse_release_version)
    })
}

fn parse_release_version(tag: &str) -> Option<Version> {
    Version::parse(tag.trim().trim_start_matches('v')).ok()
}
