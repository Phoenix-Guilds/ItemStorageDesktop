use crate::config::AppConfig;
use crate::log_github_event as log_to_window;
use crate::scanner::{self, run_admin_scan};
use crate::sync::{
    perform_admin_sync, perform_sync, CloudRetryStatus, RESUME_NETWORK_GRACE_PERIOD,
};
use chrono::{TimeZone, Utc};
use notify::{Config, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::HashMap;
use std::error::Error;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc as std_mpsc;
use std::time::SystemTime;
use tauri::Runtime;
use tokio::sync::mpsc::{channel, Receiver, Sender};
use tokio::task;
use tokio::time::{interval, sleep, Duration, MissedTickBehavior};

const REMOTE_SYNC_INTERVAL: Duration = Duration::from_secs(5 * 60);

async fn wait_after_system_resume<R: Runtime>(
    handle: &tauri::AppHandle<R>,
    last_heartbeat_at: &mut SystemTime,
) {
    if SystemTime::now()
        .duration_since(*last_heartbeat_at)
        .unwrap_or_default()
        <= Duration::from_secs(30)
    {
        return;
    }

    log_to_window(
        handle,
        "[RESUME] Возобновление после паузы; жду восстановления сети перед синхронизацией..."
            .to_string(),
    );
    sleep(RESUME_NETWORK_GRACE_PERIOD).await;
    *last_heartbeat_at = SystemTime::now();
}

async fn spawn_saved_variables_watcher(
    game_path: String,
    sender: Sender<PathBuf>,
) -> Result<(), Box<dyn Error + Send + Sync>> {
    task::spawn_blocking(move || -> Result<(), Box<dyn Error + Send + Sync>> {
        let (raw_tx, raw_rx) = std_mpsc::channel();
        let mut watcher: RecommendedWatcher = RecommendedWatcher::new(
            move |res| {
                let _ = raw_tx.send(res);
            },
            Config::default(),
        )?;

        let accounts = ["HKFIRST01", "HKFIRST02", "HKFIRST03", "HKFIRST04"];
        for account in accounts {
            // Watch the whole account directory recursively so we catch per-realm/per-character SavedVariables
            let watch_path = Path::new(&game_path).join(format!(r"WTF\Account\{}", account));
            if watch_path.exists() {
                watcher.watch(&watch_path, RecursiveMode::Recursive)?;
            }
        }

        loop {
            let res = match raw_rx.recv_timeout(Duration::from_secs(30)) {
                Ok(result) => result,
                Err(std_mpsc::RecvTimeoutError::Timeout) => return Ok(()),
                Err(std_mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("watcher event channel closed".into());
                }
            };

            let event = match res {
                Ok(event) => event,
                Err(error) => return Err(Box::new(error)),
            };

            if matches!(event.kind, EventKind::Modify(_) | EventKind::Create(_)) {
                for path in event.paths {
                    if path.file_name().and_then(|name| name.to_str())
                        == Some("ItemStorageBrowser.lua")
                    {
                        let _ = sender.blocking_send(path);
                    }
                }
            }
        }
    })
    .await??;

    Ok(())
}

fn pending_exports_path() -> Result<PathBuf, String> {
    let config_path = confy::get_configuration_file_path("item-storage-manager", None)
        .map_err(|error| error.to_string())?;
    let directory = config_path
        .parent()
        .ok_or("Не удалось определить папку настроек приложения.")?;
    Ok(directory.join("pending-character-exports.json"))
}

fn load_pending_exports() -> Result<HashMap<String, crate::scanner::CharacterExportData>, String> {
    load_pending_exports_from(&pending_exports_path()?)
}

fn load_pending_exports_from(
    path: &Path,
) -> Result<HashMap<String, crate::scanner::CharacterExportData>, String> {
    match fs::read(path) {
        Ok(contents) => serde_json::from_slice(&contents).map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
        Err(error) => Err(error.to_string()),
    }
}

fn persist_pending_exports(
    updates: &HashMap<String, crate::scanner::CharacterExportData>,
) -> Result<(), String> {
    persist_pending_exports_to(&pending_exports_path()?, updates)
}

fn persist_pending_exports_to(
    path: &Path,
    updates: &HashMap<String, crate::scanner::CharacterExportData>,
) -> Result<(), String> {
    if updates.is_empty() {
        return match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.to_string()),
        };
    }
    let contents = serde_json::to_vec(updates).map_err(|error| error.to_string())?;
    let temp_path = path.with_extension(format!("json.{}.tmp", std::process::id()));
    fs::write(&temp_path, contents).map_err(|error| error.to_string())?;
    fs::rename(&temp_path, path).map_err(|error| error.to_string())
}

pub async fn run_admin_loop<R: Runtime>(handle: tauri::AppHandle<R>, db_path: &Path) {
    let mut is_first_run = true;
    let mut pending_exports_load_error = None;
    let mut pending_updates = match load_pending_exports() {
        Ok(updates) => updates,
        Err(error) => {
            log_to_window(
                &handle,
                format!("[ERROR] Не удалось восстановить очередь отправки склада: {error}"),
            );
            pending_exports_load_error = Some(error);
            HashMap::new()
        }
    };
    let mut pending_exports_loaded = pending_exports_load_error.is_none();
    let mut pending_updates_persisted = true;
    let mut pending_cloud_status = CloudRetryStatus::default();
    let mut remote_cloud_status = CloudRetryStatus::default();
    let mut pending_retry_at = SystemTime::now();
    let mut last_remote_sync_at: Option<SystemTime> = None;
    let (watch_tx, mut watch_rx): (Sender<PathBuf>, Receiver<PathBuf>) = channel(32);
    let mut heartbeat = interval(Duration::from_secs(15));
    heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);
    heartbeat.tick().await;
    let mut last_heartbeat_at = SystemTime::now();
    let mut watcher_started = false;
    let mut watcher_game_path = String::new();

    loop {
        if !pending_exports_loaded {
            match load_pending_exports() {
                Ok(updates) => {
                    pending_updates = updates;
                    pending_exports_loaded = true;
                    pending_exports_load_error = None;
                    log_to_window(
                        &handle,
                        "[INFO] Очередь отправки склада успешно восстановлена.".to_string(),
                    );
                }
                Err(error) => {
                    if pending_exports_load_error.as_deref() != Some(error.as_str()) {
                        log_to_window(
                            &handle,
                            format!(
                                "[ERROR] Не удалось восстановить очередь отправки склада: {error}"
                            ),
                        );
                        pending_exports_load_error = Some(error);
                    }
                    sleep(Duration::from_secs(5)).await;
                    continue;
                }
            }
        }
        wait_after_system_resume(&handle, &mut last_heartbeat_at).await;
        let mut cfg_loop: AppConfig = confy::load("item-storage-manager", None).unwrap_or_default();

        if !watcher_started || watcher_game_path != cfg_loop.game_path {
            watcher_game_path = cfg_loop.game_path.clone();
            watcher_started = true;
            let watch_path = watcher_game_path.clone();
            let tx = watch_tx.clone();
            let handle_clone = handle.clone();

            tokio::spawn(async move {
                loop {
                    if let Err(e) =
                        spawn_saved_variables_watcher(watch_path.clone(), tx.clone()).await
                    {
                        log_to_window(&handle_clone, format!("[WARN] watcher restarting: {}", e));
                    }
                    sleep(Duration::from_secs(2)).await;
                }
            });
        }

        if cfg_loop.last_char_name.is_empty() || cfg_loop.last_char_logout.is_empty() {
            if let Some(c) = run_admin_scan(&cfg_loop.game_path) {
                cfg_loop.last_char_name = c.name_realm.clone();
                cfg_loop.last_char_logout = c.last_logout.to_string();
                let _ = confy::store("item-storage-manager", None, &cfg_loop);
            }
        }

        if !pending_updates_persisted {
            match persist_pending_exports(&pending_updates) {
                Ok(()) => pending_updates_persisted = true,
                Err(error) => log_to_window(
                    &handle,
                    format!("[ERROR] Не удалось сохранить очередь отправки склада: {error}"),
                ),
            }
        }

        if !pending_updates.is_empty()
            && pending_updates_persisted
            && SystemTime::now() >= pending_retry_at
        {
            let mut updated_characters: Vec<String> = pending_updates.keys().cloned().collect();
            updated_characters.sort();
            match perform_admin_sync(&handle, &mut cfg_loop, db_path, &mut pending_updates).await {
                Ok(_) => {
                    pending_updates_persisted = false;
                    pending_cloud_status.record_success(&handle);
                    pending_retry_at = SystemTime::now();
                    log_to_window(
                        &handle,
                        format!(
                            "[SUCCESS] Данные обновлены для персонажей: {}.",
                            updated_characters.join(", ")
                        ),
                    )
                }
                Err(error) => {
                    pending_cloud_status.record_failure(&handle, error.as_ref());
                    pending_retry_at = SystemTime::now() + pending_cloud_status.retry_delay();
                }
            }
        }

        tokio::select! {
            biased;
            maybe_path = watch_rx.recv() => {
                if let Some(path) = maybe_path {
                    if !path.starts_with(Path::new(&cfg_loop.game_path)) {
                        continue;
                    }

                    if let Ok(export_data) = scanner::read_last_character_export_data_from_file_path(&path) {
                        if let Ok(metadata) = fs::metadata(&path) {
                            if let Ok(modified) = metadata.modified() {
                                if let Ok(duration) = modified.duration_since(std::time::UNIX_EPOCH) {
                                    let last_logout = Utc
                                        .timestamp_opt(duration.as_secs() as i64, 0)
                                        .single()
                                        .unwrap_or_else(|| Utc.timestamp_opt(0, 0).single().unwrap());

                                    let last_logout_normalized = last_logout.naive_utc().to_string();
                                    let previous_logout_normalized = cfg_loop
                                        .last_char_logout
                                        .trim_end_matches(" UTC");
                                    let has_changes = export_data.character != cfg_loop.last_char_name
                                        || last_logout_normalized != previous_logout_normalized;

                                    if has_changes {
                                        if !is_first_run {
                                            log_to_window(&handle, format!("[EVENT] Активность: {}", export_data.character));
                                        }

                                        let character = export_data.character.clone();
                                        pending_updates.insert(character.clone(), export_data);
                                        pending_updates_persisted = false;
                                        match persist_pending_exports(&pending_updates) {
                                            Ok(()) => {
                                                pending_updates_persisted = true;
                                                cfg_loop.last_char_name = character;
                                                cfg_loop.last_char_logout = last_logout.to_string();
                                                let _ = confy::store("item-storage-manager", None, &cfg_loop);
                                            }
                                            Err(error) => log_to_window(
                                                &handle,
                                                format!("[ERROR] Очередь склада будет повторно сохранена; синхронизация пока остановлена: {error}"),
                                            ),
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            _ = heartbeat.tick() => {
                wait_after_system_resume(&handle, &mut last_heartbeat_at).await;
                let now = SystemTime::now();
                last_heartbeat_at = now;

                if let Some((_path, export_data)) = scanner::scan_latest_admin_export(&cfg_loop.game_path) {
                    let last_logout = export_data.last_updated.to_string();
                    let last_logout_normalized = export_data.last_updated.naive_utc().to_string();
                    let previous_logout_normalized = cfg_loop
                        .last_char_logout
                        .trim_end_matches(" UTC");
                    let has_changes = export_data.character != cfg_loop.last_char_name
                        || last_logout_normalized != previous_logout_normalized;

                    if has_changes {
                        if !is_first_run {
                            log_to_window(&handle, format!("[EVENT] Активность: {}", export_data.character));
                        }

                        let character = export_data.character.clone();
                        pending_updates.insert(character.clone(), export_data);
                        pending_updates_persisted = false;
                        match persist_pending_exports(&pending_updates) {
                            Ok(()) => {
                                pending_updates_persisted = true;
                                cfg_loop.last_char_name = character;
                                cfg_loop.last_char_logout = last_logout;
                                let _ = confy::store("item-storage-manager", None, &cfg_loop);
                            }
                            Err(error) => log_to_window(
                                &handle,
                                format!("[ERROR] Очередь склада будет повторно сохранена; синхронизация пока остановлена: {error}"),
                            ),
                        }
                    }

                }

                let remote_sync_due = last_remote_sync_at.map_or(true, |last_sync_at| {
                    now.duration_since(last_sync_at).unwrap_or_default()
                        >= REMOTE_SYNC_INTERVAL
                });
                if remote_sync_due {
                    last_remote_sync_at = Some(now);
                    match perform_sync(&handle, &mut cfg_loop, db_path, false).await {
                        Ok(()) => {
                            remote_cloud_status.record_success(&handle);
                        }
                        Err(error) => remote_cloud_status.record_failure(&handle, error.as_ref()),
                    }
                }
            }
        }

        is_first_run = false;
    }
}

#[cfg(test)]
mod tests {
    use super::{load_pending_exports_from, persist_pending_exports_to};
    use crate::scanner::{CharacterExportData, SectionExport};
    use chrono::Utc;
    use std::{collections::HashMap, fs};

    #[test]
    fn pending_character_exports_survive_restart_and_update_atomically() {
        let directory = std::env::temp_dir().join(format!(
            "item-storage-pending-exports-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap_or_default(),
        ));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("pending.json");
        let mut updates = HashMap::new();
        updates.insert(
            "Test-Realm".to_string(),
            CharacterExportData {
                character: "Test-Realm".into(),
                realm: Some("Realm".into()),
                money: 100,
                location: "Stormwind".into(),
                free_total_slots: 10,
                bank: SectionExport {
                    last_update: None,
                    items: Vec::new(),
                },
                bags: SectionExport {
                    last_update: None,
                    items: Vec::new(),
                },
                last_updated: Utc::now(),
            },
        );

        persist_pending_exports_to(&path, &updates).unwrap();
        let restored = load_pending_exports_from(&path).unwrap();
        assert_eq!(restored["Test-Realm"].money, 100);

        updates.get_mut("Test-Realm").unwrap().money = 200;
        persist_pending_exports_to(&path, &updates).unwrap();
        let restored = load_pending_exports_from(&path).unwrap();
        assert_eq!(restored["Test-Realm"].money, 200);

        persist_pending_exports_to(&path, &HashMap::new()).unwrap();
        assert!(load_pending_exports_from(&path).unwrap().is_empty());
        fs::remove_dir_all(directory).unwrap();
    }
}
