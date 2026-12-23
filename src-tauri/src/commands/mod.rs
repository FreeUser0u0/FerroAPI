pub mod codegen;
pub mod cookies;
pub mod environment;
pub mod http;
pub mod import;
pub mod loadtest;
pub mod mock;
pub mod settings;
pub mod stream;
pub mod workspace;

use std::path::PathBuf;

use crate::error::{ErrorCode, FerroError, FerroResult};

/// Resolve the OS app-config directory used for machine-local state.
pub(crate) fn app_config_dir(app: &tauri::AppHandle) -> FerroResult<PathBuf> {
    use tauri::Manager;
    app.path().app_config_dir().map_err(|error| {
        FerroError::new(ErrorCode::Io, "Failed to resolve the app config directory")
            .with_detail(error.to_string())
    })
}
