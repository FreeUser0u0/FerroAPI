use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::environment::{TemplateResolveInput, TemplateResult};
use crate::models::snippet::{SnippetInput, SnippetResult};
use crate::state::AppState;

fn not_implemented<T>() -> FerroResult<T> {
    Err(FerroError::new(
        ErrorCode::Internal,
        "Template and snippet commands are not implemented in this build",
    ))
}

/// Resolve `{{variable}}` tokens for a read-only preview.
#[tauri::command]
pub async fn template_resolve(
    _state: tauri::State<'_, AppState>,
    _input: TemplateResolveInput,
) -> FerroResult<TemplateResult> {
    not_implemented()
}

/// Generate a cURL, Python or JavaScript snippet.
#[tauri::command]
pub async fn codegen_snippet(
    _state: tauri::State<'_, AppState>,
    _input: SnippetInput,
) -> FerroResult<SnippetResult> {
    not_implemented()
}
