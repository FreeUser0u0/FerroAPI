use crate::error::FerroResult;
use crate::models::settings::AppSettings;
use crate::storage::settings::SettingsStore;

use super::app_config_dir;

/// Load machine-local settings, returning defaults when no file exists.
#[tauri::command]
pub async fn settings_get(app: tauri::AppHandle) -> FerroResult<AppSettings> {
    let directory = app_config_dir(&app)?;
    SettingsStore::new(directory).load()
}

/// Validate and save machine-local settings.
#[tauri::command]
pub async fn settings_save(
    app: tauri::AppHandle,
    settings: AppSettings,
) -> FerroResult<AppSettings> {
    let directory = app_config_dir(&app)?;
    SettingsStore::new(directory).save(&settings)
}
