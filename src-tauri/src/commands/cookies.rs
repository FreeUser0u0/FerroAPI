use crate::cookies::CookieList;
use crate::error::FerroResult;
use crate::state::AppState;

/// List captured cookies with masked values.
#[tauri::command]
pub async fn cookies_list(state: tauri::State<'_, AppState>) -> FerroResult<CookieList> {
    Ok(state.clients.cookies.list())
}

/// Remove one cookie by its exact domain, name and path.
#[tauri::command]
pub async fn cookies_delete(
    state: tauri::State<'_, AppState>,
    domain: String,
    name: String,
    path: String,
) -> FerroResult<bool> {
    Ok(state.clients.cookies.delete(&domain, &name, &path))
}

/// Remove every cookie from the in-memory jar.
#[tauri::command]
pub async fn cookies_clear(state: tauri::State<'_, AppState>) -> FerroResult<usize> {
    Ok(state.clients.cookies.clear())
}
