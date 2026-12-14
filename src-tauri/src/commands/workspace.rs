use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::request::RequestFile;
use crate::models::workspace::{
    CreatedFolder, LoadedRequest, SavedRequest, WorkspaceInfo, WorkspaceTree,
};

fn not_implemented() -> FerroError {
    FerroError::new(
        ErrorCode::Internal,
        "Workspace storage is not implemented yet",
    )
}

/// Phase 2 contract stubs. The Rust Core packet replaces these bodies with the
/// real storage layer. Signatures and JS-visible argument names are frozen.
#[tauri::command]
pub async fn workspace_open(path: String) -> FerroResult<WorkspaceInfo> {
    let _ = path;
    Err(not_implemented())
}

#[tauri::command]
pub async fn workspace_restore() -> FerroResult<Option<WorkspaceInfo>> {
    Ok(None)
}

#[tauri::command]
pub async fn workspace_close() -> FerroResult<()> {
    Ok(())
}

#[tauri::command]
pub async fn workspace_tree() -> FerroResult<WorkspaceTree> {
    Err(not_implemented())
}

#[tauri::command]
pub async fn workspace_create_folder(parent: String, name: String) -> FerroResult<CreatedFolder> {
    let _ = (parent, name);
    Err(not_implemented())
}

#[tauri::command]
pub async fn workspace_create_request(
    folder: String,
    name: String,
    request: RequestFile,
) -> FerroResult<SavedRequest> {
    let _ = (folder, name, request);
    Err(not_implemented())
}

#[tauri::command]
pub async fn request_load(path: String) -> FerroResult<LoadedRequest> {
    let _ = path;
    Err(not_implemented())
}

#[tauri::command]
pub async fn request_save(
    path: String,
    request: RequestFile,
    base_hash: String,
    force: bool,
) -> FerroResult<SavedRequest> {
    let _ = (path, request, base_hash, force);
    Err(not_implemented())
}

#[tauri::command]
pub async fn entry_delete(path: String) -> FerroResult<()> {
    let _ = path;
    Err(not_implemented())
}
