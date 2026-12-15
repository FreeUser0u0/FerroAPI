use crate::error::FerroResult;
use crate::models::environment::{EnvironmentList, EnvironmentValue, LoadedEnvironment};
use crate::state::AppState;
use crate::storage::Workspace;

use super::workspace::with_workspace;

/// List environments and the active/default selection.
#[tauri::command]
pub async fn environment_list(state: tauri::State<'_, AppState>) -> FerroResult<EnvironmentList> {
    with_workspace(state.inner(), Workspace::list_environments)
}

/// Load one environment with its public hashes and split values.
#[tauri::command]
pub async fn environment_load(
    state: tauri::State<'_, AppState>,
    name: String,
) -> FerroResult<LoadedEnvironment> {
    with_workspace(state.inner(), |workspace| {
        workspace.environment_store()?.load(&name)
    })
}

/// Create an empty environment, never overwriting an existing one.
#[tauri::command]
pub async fn environment_create(
    state: tauri::State<'_, AppState>,
    name: String,
) -> FerroResult<LoadedEnvironment> {
    with_workspace(state.inner(), |workspace| {
        workspace.environment_store()?.create(&name)
    })
}

/// Save public and secret values with conflict detection.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn environment_save(
    state: tauri::State<'_, AppState>,
    name: String,
    values: Vec<EnvironmentValue>,
    secrets: Vec<EnvironmentValue>,
    base_hash: String,
    secret_base_hash: Option<String>,
    force: bool,
) -> FerroResult<LoadedEnvironment> {
    with_workspace(state.inner(), |workspace| {
        workspace.environment_store()?.save(
            &name,
            &values,
            &secrets,
            &base_hash,
            secret_base_hash.as_deref(),
            force,
        )
    })
}

/// Move an environment and its secrets file to the Recycle Bin.
#[tauri::command]
pub async fn environment_delete(
    state: tauri::State<'_, AppState>,
    name: String,
) -> FerroResult<()> {
    with_workspace(state.inner(), |workspace| {
        workspace.delete_environment(&name)
    })
}

/// Activate an environment, or clear the selection with `null`.
#[tauri::command]
pub async fn environment_activate(
    state: tauri::State<'_, AppState>,
    name: Option<String>,
) -> FerroResult<Option<String>> {
    with_workspace(state.inner(), |workspace| {
        workspace.activate_environment(name.as_deref())
    })
}
