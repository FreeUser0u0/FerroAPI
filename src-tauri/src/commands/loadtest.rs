use tauri::ipc::Channel;

use crate::error::FerroResult;
use crate::models::loadtest::{LoadTestEvent, LoadTestInput, LoadTestStarted};
use crate::models::settings::DEFAULT_LOAD_TEST_TIMEOUT_MS;
use crate::state::AppState;
use crate::storage::settings::SettingsStore;

use super::app_config_dir;

/// Start a bounded load test and stream progress through `onEvent`.
#[tauri::command]
pub async fn loadtest_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    input: LoadTestInput,
    on_event: Channel<LoadTestEvent>,
) -> FerroResult<LoadTestStarted> {
    let timeout_ms = app_config_dir(&app)
        .ok()
        .and_then(|directory| SettingsStore::new(directory).load().ok())
        .map_or(DEFAULT_LOAD_TEST_TIMEOUT_MS, |settings| {
            settings.load_test_timeout_ms
        });
    let emit = move |event| {
        if let Err(error) = on_event.send(event) {
            log::warn!("Failed to send a load-test event: {error}");
        }
    };
    let run_id = crate::loadtest::start(state.inner(), input, timeout_ms, emit).await?;
    Ok(LoadTestStarted { run_id })
}

/// Cancel one active load test. Returns whether it was running.
#[tauri::command]
pub async fn loadtest_cancel(
    state: tauri::State<'_, AppState>,
    run_id: String,
) -> FerroResult<bool> {
    Ok(state.cancel_load_test(&run_id))
}
