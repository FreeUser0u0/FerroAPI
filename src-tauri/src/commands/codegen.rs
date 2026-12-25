use crate::codegen;
use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::environment::{TemplateResolveInput, TemplateResult};
use crate::models::snippet::{SnippetInput, SnippetResult};
use crate::state::AppState;
use crate::template::{SecretHandling, VariableValues, resolve_request};

/// Resolve the environment values for a template or snippet request.
///
/// A scratch request with no workspace resolves with no environment. An explicit
/// environment without a workspace is `NOT_FOUND`.
fn environment_values(
    state: &AppState,
    requested: Option<&str>,
) -> FerroResult<(Option<String>, VariableValues)> {
    let guard = state.workspace.lock();
    match guard.as_ref() {
        Some(workspace) => workspace.environment_values(requested),
        None if requested.is_some() => Err(FerroError::new(
            ErrorCode::NotFound,
            "Environment was not found",
        )),
        None => Ok((None, VariableValues::new())),
    }
}

/// Resolve `{{variable}}` tokens for a read-only preview.
#[tauri::command]
pub async fn template_resolve(
    state: tauri::State<'_, AppState>,
    input: TemplateResolveInput,
) -> FerroResult<TemplateResult> {
    let (environment, values) = environment_values(state.inner(), input.environment.as_deref())?;
    let resolved = resolve_request(&input.request, &values, SecretHandling::Mask);
    Ok(TemplateResult {
        request: resolved.request,
        environment,
        used: resolved.used,
        missing: resolved.missing,
    })
}

/// Generate a cURL, Python or JavaScript snippet.
#[tauri::command]
pub async fn codegen_snippet(
    state: tauri::State<'_, AppState>,
    input: SnippetInput,
) -> FerroResult<SnippetResult> {
    let (environment, values) = environment_values(state.inner(), input.environment.as_deref())?;
    let generated = codegen::generate(
        &input.request,
        input.language,
        &values,
        input.redact_secrets,
    )?;
    let redacted = generated.redacted;
    Ok(SnippetResult {
        language: input.language,
        code: generated.code,
        environment,
        used: generated.used,
        missing: generated.missing,
        redacted,
    })
}
