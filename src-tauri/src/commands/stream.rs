use crate::error::FerroResult;
use crate::models::stream::{StreamConnectInput, StreamOpened, WsOutgoing};
use crate::state::AppState;
use crate::stream::{sse, ws};

/// Open a WebSocket connection and return its handshake information.
#[tauri::command]
pub async fn stream_ws_connect(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    input: StreamConnectInput,
) -> FerroResult<StreamOpened> {
    ws::connect(app, state.inner(), input).await
}

/// Queue one outgoing WebSocket message.
#[tauri::command]
pub async fn stream_ws_send(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    message: WsOutgoing,
) -> FerroResult<bool> {
    state.streams.send_ws(&connection_id, message)
}

/// Close a WebSocket connection.
#[tauri::command]
pub async fn stream_ws_close(
    state: tauri::State<'_, AppState>,
    connection_id: String,
) -> FerroResult<bool> {
    Ok(state.streams.close(&connection_id))
}

/// Open a Server-Sent Events connection and return its handshake information.
#[tauri::command]
pub async fn stream_sse_connect(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    input: StreamConnectInput,
) -> FerroResult<StreamOpened> {
    sse::connect(app, state.inner(), input).await
}

/// Close a Server-Sent Events connection.
#[tauri::command]
pub async fn stream_sse_close(
    state: tauri::State<'_, AppState>,
    connection_id: String,
) -> FerroResult<bool> {
    Ok(state.streams.close(&connection_id))
}

/// Toggle automatic reconnect for an open SSE connection.
#[tauri::command]
pub async fn stream_set_auto_reconnect(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    auto_reconnect: bool,
) -> FerroResult<bool> {
    Ok(state
        .streams
        .set_auto_reconnect(&connection_id, auto_reconnect))
}

/// Close every live connection. Returns how many were active.
#[tauri::command]
pub async fn stream_close_all(state: tauri::State<'_, AppState>) -> FerroResult<usize> {
    Ok(state.streams.close_all())
}
