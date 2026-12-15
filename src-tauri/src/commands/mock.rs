use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::mock::{LoadedMock, MockLogEntry, MockRoute, MockStatus, MockSummary};
use crate::state::AppState;
use crate::storage::settings::SettingsStore;

use super::app_config_dir;
use super::workspace::with_workspace;

/// List mock route summaries.
#[tauri::command]
pub async fn mock_list(state: tauri::State<'_, AppState>) -> FerroResult<Vec<MockSummary>> {
    with_workspace(state.inner(), |workspace| workspace.mock_store()?.list())
}

/// Load one mock route and its raw-byte hash.
#[tauri::command]
pub async fn mock_load(state: tauri::State<'_, AppState>, name: String) -> FerroResult<LoadedMock> {
    with_workspace(state.inner(), |workspace| {
        workspace.mock_store()?.load(&name)
    })
}

/// Create a default mock route without overwriting an existing file.
#[tauri::command]
pub async fn mock_create(
    state: tauri::State<'_, AppState>,
    name: String,
) -> FerroResult<LoadedMock> {
    let mock = with_workspace(state.inner(), |workspace| {
        workspace.mock_store()?.create(&name)
    })?;
    reload_if_running(state.inner())?;
    Ok(mock)
}

/// Save a mock route with conflict detection.
#[tauri::command]
pub async fn mock_save(
    state: tauri::State<'_, AppState>,
    name: String,
    mock: MockRoute,
    base_hash: String,
    force: bool,
) -> FerroResult<LoadedMock> {
    let saved = with_workspace(state.inner(), |workspace| {
        workspace
            .mock_store()?
            .save(&name, &mock, &base_hash, force)
    })?;
    reload_if_running(state.inner())?;
    Ok(saved)
}

/// Move a mock route to the OS Recycle Bin.
#[tauri::command]
pub async fn mock_delete(state: tauri::State<'_, AppState>, name: String) -> FerroResult<()> {
    with_workspace(state.inner(), |workspace| {
        workspace.mock_store()?.delete(&name)
    })?;
    reload_if_running(state.inner())
}

/// Bind and start the mock server with the current settings and routes.
#[tauri::command]
pub async fn mock_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> FerroResult<MockStatus> {
    if state.mock.lock().is_running() {
        return Ok(state.mock.lock().status());
    }
    let config_dir = app_config_dir(&app)?;
    let settings = SettingsStore::new(config_dir).load()?;
    let routes = with_workspace(state.inner(), |workspace| {
        workspace.mock_store()?.load_all()
    })?;
    let listener = tokio::net::TcpListener::bind((settings.mock_host.as_str(), settings.mock_port))
        .await
        .map_err(|error| {
            FerroError::new(ErrorCode::Io, "Failed to bind the mock server")
                .with_detail(error.to_string())
                .with_path(format!("{}:{}", settings.mock_host, settings.mock_port))
        })?;
    state
        .mock
        .lock()
        .start_with_listener(&settings.mock_host, listener, routes)
}

/// Stop the mock server. Idle servers stay idle.
#[tauri::command]
pub async fn mock_stop(state: tauri::State<'_, AppState>) -> FerroResult<MockStatus> {
    with_workspace(state.inner(), |_| Ok(()))?;
    stop_server(state.inner()).await;
    Ok(MockStatus::stopped())
}

/// Current mock server status, even without a workspace.
#[tauri::command]
pub async fn mock_status(state: tauri::State<'_, AppState>) -> FerroResult<MockStatus> {
    Ok(state.mock.lock().status())
}

/// Re-read mock files and swap the active routes.
#[tauri::command]
pub async fn mock_reload(state: tauri::State<'_, AppState>) -> FerroResult<MockStatus> {
    with_workspace(state.inner(), |_| Ok(()))?;
    if !state.mock.lock().is_running() {
        return Ok(MockStatus::stopped());
    }
    reload_if_running(state.inner())?;
    Ok(state.mock.lock().status())
}

/// Newest 200 log entries, newest first.
#[tauri::command]
pub async fn mock_log(state: tauri::State<'_, AppState>) -> FerroResult<Vec<MockLogEntry>> {
    Ok(state.mock.lock().log())
}

/// Empty the request log without stopping the server.
#[tauri::command]
pub async fn mock_clear_log(state: tauri::State<'_, AppState>) -> FerroResult<()> {
    with_workspace(state.inner(), |_| Ok(()))?;
    state.mock.lock().clear_log();
    Ok(())
}

fn reload_if_running(state: &AppState) -> FerroResult<()> {
    if !state.mock.lock().is_running() {
        return Ok(());
    }
    let routes = with_workspace(state, |workspace| workspace.mock_store()?.load_all())?;
    state.mock.lock().reload(routes)?;
    Ok(())
}

/// Stop the server before the workspace changes or closes.
pub(crate) async fn stop_server(state: &AppState) {
    let running = state.mock.lock().take_running();
    if let Some(running) = running {
        running.stop().await;
    }
}
