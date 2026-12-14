use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::environment::{EnvironmentList, EnvironmentValue, LoadedEnvironment};
use crate::state::AppState;

fn not_implemented<T>() -> FerroResult<T> {
    Err(FerroError::new(
        ErrorCode::Internal,
        "Environment commands are not implemented in this build",
    ))
}

/// List environments and the active/default selection.
#[tauri::command]
pub async fn environment_list(_state: tauri::State<'_, AppState>) -> FerroResult<EnvironmentList> {
    not_implemented()
}

/// Load one environment with its public hashes and split values.
#[tauri::command]
pub async fn environment_load(
    _state: tauri::State<'_, AppState>,
    _name: String,
) -> FerroResult<LoadedEnvironment> {
    not_implemented()
}

/// Create an empty environment, never overwriting an existing one.
#[tauri::command]
pub async fn environment_create(
    _state: tauri::State<'_, AppState>,
    _name: String,
) -> FerroResult<LoadedEnvironment> {
    not_implemented()
}

/// Save public and secret values with conflict detection.
#[tauri::command]
pub async fn environment_save(
    _state: tauri::State<'_, AppState>,
    _name: String,
    _values: Vec<EnvironmentValue>,
    _secrets: Vec<EnvironmentValue>,
    _base_hash: String,
    _secret_base_hash: Option<String>,
    _force: bool,
) -> FerroResult<LoadedEnvironment> {
    not_implemented()
}

/// Move an environment and its secrets file to the Recycle Bin.
#[tauri::command]
pub async fn environment_delete(
    _state: tauri::State<'_, AppState>,
    _name: String,
) -> FerroResult<()> {
    not_implemented()
}

/// Activate an environment, or clear the selection with `null`.
#[tauri::command]
pub async fn environment_activate(
    _state: tauri::State<'_, AppState>,
    _name: Option<String>,
) -> FerroResult<Option<String>> {
    not_implemented()
}
