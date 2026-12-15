use std::path::{Path, PathBuf};

use tauri::{Emitter, Manager};

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::request::RequestFile;
use crate::models::workspace::{
    CreatedFolder, LoadedRequest, SavedRequest, WorkspaceChanged, WorkspaceInfo, WorkspaceTree,
};
use crate::state::AppState;
use crate::storage::{self, Workspace};

fn no_workspace() -> FerroError {
    FerroError::new(ErrorCode::NoWorkspace, "No workspace is open")
}

fn app_config_dir(app: &tauri::AppHandle) -> FerroResult<PathBuf> {
    app.path().app_config_dir().map_err(|error| {
        FerroError::new(ErrorCode::Io, "Failed to resolve the app config directory")
            .with_detail(error.to_string())
    })
}

fn workspace_sink(app: &tauri::AppHandle) -> impl Fn(WorkspaceChanged) + Send + 'static {
    let handle = app.clone();
    move |changed| {
        if let Err(error) = handle.emit(storage::EVENT_WORKSPACE_CHANGED, changed) {
            log::warn!("Failed to emit the workspace change event: {error}");
        }
    }
}

pub(crate) fn with_workspace<T>(
    state: &AppState,
    action: impl FnOnce(&Workspace) -> FerroResult<T>,
) -> FerroResult<T> {
    let guard = state.workspace.lock();
    let workspace = guard.as_ref().ok_or_else(no_workspace)?;
    action(workspace)
}

fn replace_workspace(state: &AppState, workspace: Workspace) {
    let previous = state.workspace.lock().replace(workspace);
    drop(previous);
}

fn take_workspace(state: &AppState) -> Option<Workspace> {
    state.workspace.lock().take()
}

/// Open a folder chosen in the native dialog and start watching it.
#[tauri::command]
pub async fn workspace_open(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    path: String,
) -> FerroResult<WorkspaceInfo> {
    let config_dir = app_config_dir(&app)?;
    let (workspace, info) =
        Workspace::open_with_config(Path::new(&path), workspace_sink(&app), Some(&config_dir))?;
    storage::state::remember(&config_dir, &info.root)?;
    replace_workspace(state.inner(), workspace);
    Ok(info)
}

/// Reopen the workspace remembered in app-local state.
#[tauri::command]
pub async fn workspace_restore(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> FerroResult<Option<WorkspaceInfo>> {
    let config_dir = app_config_dir(&app)?;
    let Some(root) = storage::state::restore(&config_dir)? else {
        return Ok(None);
    };
    let (workspace, info) =
        Workspace::open_with_config(Path::new(&root), workspace_sink(&app), Some(&config_dir))?;
    replace_workspace(state.inner(), workspace);
    Ok(Some(info))
}

/// Stop watching and forget the current workspace.
#[tauri::command]
pub async fn workspace_close(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> FerroResult<()> {
    let config_dir = app_config_dir(&app)?;
    drop(take_workspace(state.inner()));
    storage::state::clear(&config_dir)?;
    Ok(())
}

/// Rescan the workspace from disk.
#[tauri::command]
pub async fn workspace_tree(state: tauri::State<'_, AppState>) -> FerroResult<WorkspaceTree> {
    with_workspace(state.inner(), Workspace::tree)
}

/// Create a folder inside an existing workspace folder.
#[tauri::command]
pub async fn workspace_create_folder(
    state: tauri::State<'_, AppState>,
    parent: String,
    name: String,
) -> FerroResult<CreatedFolder> {
    with_workspace(state.inner(), |workspace| {
        workspace.files().create_folder(&parent, &name)
    })
}

/// Create a new request file inside an existing workspace folder.
#[tauri::command]
pub async fn workspace_create_request(
    state: tauri::State<'_, AppState>,
    folder: String,
    name: String,
    request: RequestFile,
) -> FerroResult<SavedRequest> {
    with_workspace(state.inner(), |workspace| {
        workspace.files().create_request(&folder, &name, &request)
    })
}

/// Load a request file and hash its current bytes.
#[tauri::command]
pub async fn request_load(
    state: tauri::State<'_, AppState>,
    path: String,
) -> FerroResult<LoadedRequest> {
    with_workspace(state.inner(), |workspace| workspace.files().load(&path))
}

/// Save an existing request file with conflict detection.
#[tauri::command]
pub async fn request_save(
    state: tauri::State<'_, AppState>,
    path: String,
    request: RequestFile,
    base_hash: String,
    force: bool,
) -> FerroResult<SavedRequest> {
    with_workspace(state.inner(), |workspace| {
        workspace.files().save(&path, &request, &base_hash, force)
    })
}

/// Move a file or folder to the Recycle Bin.
#[tauri::command]
pub async fn entry_delete(state: tauri::State<'_, AppState>, path: String) -> FerroResult<()> {
    with_workspace(state.inner(), |workspace| workspace.files().delete(&path))
}
