//! Workspace storage for Git-native request files.
//!
//! The workspace root plus the files on disk are the only source of truth. Every
//! user-provided path passes through [`WorkspaceGuard`] before it touches the
//! filesystem, writes are atomic, and the watcher suppresses the echoes caused by
//! FerroAPI's own writes and deletes.

pub mod atomic;
pub mod entry;
pub mod environment;
pub mod guard;
pub mod mock;
pub mod naming;
pub mod request;
pub mod settings;
pub mod state;
pub mod tree;
pub mod watcher;
pub mod workspace;

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub use self::environment::{
    ENVIRONMENT_CONFLICT_MESSAGE, ENVIRONMENTS_DIR, EnvironmentStore, MAX_ENVIRONMENT_FILE_BYTES,
};
pub use self::guard::WorkspaceGuard;
pub use self::mock::{MAX_MOCK_FILE_BYTES, MOCK_CONFLICT_MESSAGE, MOCKS_DIR, MockStore};
pub use self::naming::{
    ENVIRONMENT_SECRETS_SUFFIX, ENVIRONMENT_SUFFIX, MAX_DISPLAY_NAME_CHARS,
    MAX_ENVIRONMENT_NAME_CHARS, REQUEST_SUFFIX, environment_name_from_file_name,
    is_request_file_name, request_display_name, sanitize_display_name, sanitize_environment_name,
    validate_display_name, validate_environment_name,
};
pub use self::settings::{MAX_SETTINGS_BYTES, SETTINGS_FILE, SettingsStore};
pub use self::tree::{ScanOutcome, scan as scan_tree};
pub use self::watcher::{EchoSuppression, WorkspaceWatcher};
pub use self::workspace::{
    PreparedWorkspace, Workspace, WorkspaceFiles, prepare as prepare_workspace,
};

use crate::error::{ErrorCode, FerroError, FerroResult};

/// Directory that holds tracked workspace metadata.
pub const METADATA_DIR: &str = ".ferroapi";
/// Tracked workspace metadata file.
pub const METADATA_FILE: &str = "workspace.json";
/// Ignore file created next to the workspace metadata.
pub const METADATA_GITIGNORE: &str = ".gitignore";
/// Contents of the generated metadata ignore file.
pub const METADATA_GITIGNORE_CONTENTS: &str = "*.secrets.json\n";
/// App event emitted after debounced filesystem changes.
pub const EVENT_WORKSPACE_CHANGED: &str = "workspace:changed";
/// App event emitted with batched live connection events.
pub const EVENT_STREAM: &str = "stream:event";
/// Largest request file that can be loaded, in bytes.
pub const MAX_REQUEST_BYTES: u64 = 4 * 1024 * 1024;
/// Time window used to suppress the echoes of our own filesystem operations.
pub const ECHO_WINDOW: Duration = Duration::from_secs(3);
/// Quiet period that coalesces watcher events.
pub const WATCH_DEBOUNCE: Duration = Duration::from_millis(250);
/// Maximum number of path segments a scanned entry may have.
pub const MAX_SCAN_DEPTH: usize = 32;
/// UTF-8 byte-order mark, which request files must not start with.
pub const UTF8_BOM: [u8; 3] = [0xEF, 0xBB, 0xBF];

/// Render a native path without the Windows verbatim prefix, for display only.
pub fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix("\\\\?\\UNC\\") {
        format!("\\\\{rest}")
    } else if let Some(rest) = text.strip_prefix("\\\\?\\") {
        rest.to_owned()
    } else {
        text.into_owned()
    }
}

/// Current time as Unix epoch milliseconds.
pub(crate) fn now_millis() -> u64 {
    system_time_millis(SystemTime::now())
}

/// Convert a system time into Unix epoch milliseconds.
pub(crate) fn system_time_millis(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

pub(crate) fn path_not_allowed(message: impl Into<String>) -> FerroError {
    FerroError::new(ErrorCode::PathNotAllowed, message)
}

pub(crate) fn io_error(
    message: &str,
    path: impl Into<String>,
    error: &std::io::Error,
) -> FerroError {
    FerroError::new(ErrorCode::Io, message)
        .with_detail(error.to_string())
        .with_path(path)
}

/// Check or create a metadata subdirectory that must be a real folder.
pub(crate) fn prepare_directory(
    path: &Path,
    create: bool,
    label: &str,
) -> FerroResult<Option<PathBuf>> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(
                    path_not_allowed(format!("The {label} is not a regular folder"))
                        .with_path(display_path(path)),
                );
            }
            Ok(Some(path.to_path_buf()))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if !create {
                return Ok(None);
            }
            match std::fs::create_dir(path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => {
                    return Err(io_error(
                        &format!("Failed to create the {label}"),
                        display_path(path),
                        &error,
                    ));
                }
            }
            let metadata = std::fs::symlink_metadata(path).map_err(|error| {
                io_error("Failed to inspect the folder", display_path(path), &error)
            })?;
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(
                    path_not_allowed(format!("The {label} is not a regular folder"))
                        .with_path(display_path(path)),
                );
            }
            Ok(Some(path.to_path_buf()))
        }
        Err(error) => Err(io_error(
            "Failed to inspect the folder",
            display_path(path),
            &error,
        )),
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::display_path;

    #[test]
    fn display_path_strips_the_verbatim_prefix() {
        assert_eq!(
            display_path(Path::new(r"\\?\C:\Dev\api")),
            r"C:\Dev\api".to_owned()
        );
        assert_eq!(
            display_path(Path::new(r"\\?\UNC\server\share")),
            r"\\server\share".to_owned()
        );
        assert_eq!(
            display_path(Path::new(r"C:\Dev\api")),
            r"C:\Dev\api".to_owned()
        );
    }
}
