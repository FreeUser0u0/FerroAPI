use std::fs;
use std::path::Path;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::import;
use crate::models::import::{ImportApplyInput, ImportPreview, ImportResult};
use crate::models::workspace::ImportDestination;
use crate::state::AppState;

use super::workspace::with_workspace;

fn preview(state: &AppState, plan: crate::models::import::ImportPlan) -> ImportPreview {
    let mut cache = state.imports.lock();
    let import_id = cache.insert(plan.clone());
    plan.preview(import_id)
}

/// Read an import file chosen in the native dialog and cache its preview.
#[tauri::command]
pub async fn import_preview_file(
    state: tauri::State<'_, AppState>,
    path: String,
) -> FerroResult<ImportPreview> {
    let plan = import::parse_file(Path::new(&path))?;
    Ok(preview(state.inner(), plan))
}

/// Parse pasted text, such as a cURL command, and cache its preview.
#[tauri::command]
pub async fn import_preview_text(
    state: tauri::State<'_, AppState>,
    text: String,
    kind: Option<String>,
) -> FerroResult<ImportPreview> {
    let plan = import::parse_text(&text, kind.as_deref())?;
    Ok(preview(state.inner(), plan))
}

/// Write the cached preview into the workspace.
#[tauri::command]
pub async fn import_apply(
    state: tauri::State<'_, AppState>,
    input: ImportApplyInput,
) -> FerroResult<ImportResult> {
    let plan = state.imports.lock().get(&input.import_id).ok_or_else(|| {
        FerroError::new(
            ErrorCode::NotFound,
            "The import preview expired. Start the import again.",
        )
    })?;
    let result = with_workspace(state.inner(), |workspace| {
        import::apply::apply(workspace, &plan, &input)
    })?;
    state.imports.lock().remove(&input.import_id);
    Ok(result)
}

/// Drop a cached preview without applying it.
#[tauri::command]
pub async fn import_cancel(
    state: tauri::State<'_, AppState>,
    import_id: String,
) -> FerroResult<bool> {
    Ok(state.imports.lock().remove(&import_id))
}

/// Validate a folder chosen as an import destination.
#[tauri::command]
pub async fn import_destination(
    state: tauri::State<'_, AppState>,
    path: String,
) -> FerroResult<ImportDestination> {
    with_workspace(state.inner(), |workspace| {
        let canonical = fs::canonicalize(Path::new(&path)).map_err(|error| {
            crate::storage::io_error("Failed to open the chosen folder", "", &error)
        })?;
        if !canonical.is_dir() {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "Choose a folder as the import destination",
            ));
        }
        let relative = workspace.files().guard().relative_from(&canonical)?;
        let name = if relative.is_empty() {
            workspace.name().to_owned()
        } else {
            canonical
                .file_name()
                .and_then(|name| name.to_str())
                .map(str::to_owned)
                .unwrap_or_else(|| relative.clone())
        };
        Ok(ImportDestination {
            path: relative,
            name,
        })
    })
}
