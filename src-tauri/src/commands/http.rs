use crate::error::FerroResult;
use crate::http::executor;
use crate::models::request::SendRequestInput;
use crate::models::response::{BodyChunk, HttpResponseMeta, SavedResponse};
use crate::state::AppState;

/// Execute an HTTP request and return its metadata plus a bounded body preview.
#[tauri::command]
pub async fn http_send(
    state: tauri::State<'_, AppState>,
    input: SendRequestInput,
) -> FerroResult<HttpResponseMeta> {
    executor::send(state.inner(), input).await
}

/// Cancel an in-flight request. Returns whether a matching request existed.
#[tauri::command]
pub async fn http_cancel(
    state: tauri::State<'_, AppState>,
    request_id: String,
) -> FerroResult<bool> {
    Ok(executor::cancel(state.inner(), &request_id))
}

/// Read a chunk of the cached response body.
#[tauri::command]
pub async fn http_response_chunk(
    state: tauri::State<'_, AppState>,
    request_id: String,
    offset: u64,
    length: u64,
) -> FerroResult<BodyChunk> {
    executor::response_chunk(state.inner(), &request_id, offset, length)
}

/// Save the cached response body to a path chosen by the user.
#[tauri::command]
pub async fn http_response_save(
    state: tauri::State<'_, AppState>,
    request_id: String,
    dest_path: String,
) -> FerroResult<SavedResponse> {
    executor::save_response(state.inner(), &request_id, &dest_path).await
}

/// Drop a cached response and stop any request that is still in flight.
#[tauri::command]
pub async fn http_response_release(
    state: tauri::State<'_, AppState>,
    request_id: String,
) -> FerroResult<()> {
    executor::release(state.inner(), &request_id);
    Ok(())
}
