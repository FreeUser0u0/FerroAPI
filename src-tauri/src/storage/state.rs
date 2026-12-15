//! App-local state stored outside the repository.
//!
//! The last opened workspace and the active environment per workspace are
//! remembered here. The file lives in the Tauri app-config directory and is
//! never tracked by Git.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::FerroResult;
use crate::storage::atomic::{WriteMode, serialize_canonical, write_atomic};
use crate::storage::{display_path, io_error};

/// Name of the app-local state file.
pub const APP_STATE_FILE: &str = "state.json";

fn default_version() -> u32 {
    1
}

/// Contents of `state.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppLocalState {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_workspace: Option<String>,
    /// Active environment name keyed by canonical workspace root.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub active_environments: BTreeMap<String, String>,
}

impl Default for AppLocalState {
    fn default() -> Self {
        Self {
            version: 1,
            last_workspace: None,
            active_environments: BTreeMap::new(),
        }
    }
}

/// Path of the app-local state file inside a config directory.
pub fn state_path(config_dir: &Path) -> PathBuf {
    config_dir.join(APP_STATE_FILE)
}

/// Read app-local state, falling back to defaults when it is missing or invalid.
///
/// A corrupt preferences file must never stop the app from starting.
pub fn read(config_dir: &Path) -> AppLocalState {
    let path = state_path(config_dir);
    let Ok(bytes) = fs::read(&path) else {
        return AppLocalState::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_else(|error| {
        log::warn!(
            "Ignoring invalid app state at {}: {error}",
            display_path(&path)
        );
        AppLocalState::default()
    })
}

/// Remembered workspace root, if any.
pub fn last_workspace(config_dir: &Path) -> Option<String> {
    read(config_dir)
        .last_workspace
        .filter(|root| !root.trim().is_empty())
}

/// Remember a workspace root for the next start.
///
/// The active-environment map is preserved.
pub fn remember(config_dir: &Path, root: &str) -> FerroResult<()> {
    let mut state = read(config_dir);
    state.last_workspace = Some(root.to_owned());
    write_state(config_dir, &state)
}

/// Forget the remembered workspace.
///
/// Only `lastWorkspace` is cleared; active environments are preserved.
pub fn clear(config_dir: &Path) -> FerroResult<()> {
    let mut state = read(config_dir);
    state.last_workspace = None;
    write_state(config_dir, &state)
}

/// Remembered active environment name for a canonical workspace root.
pub fn active_environment(config_dir: &Path, root: &str) -> Option<String> {
    read(config_dir)
        .active_environments
        .get(root)
        .cloned()
        .filter(|name| !name.trim().is_empty())
}

/// Set or clear the active environment for a canonical workspace root.
pub fn set_active_environment(
    config_dir: &Path,
    root: &str,
    name: Option<&str>,
) -> FerroResult<()> {
    let mut state = read(config_dir);
    match name.map(str::trim).filter(|name| !name.is_empty()) {
        Some(name) => {
            state
                .active_environments
                .insert(root.to_owned(), name.to_owned());
        }
        None => {
            state.active_environments.remove(root);
        }
    }
    write_state(config_dir, &state)
}

/// Read the remembered workspace, clearing it when the folder is gone.
pub fn restore(config_dir: &Path) -> FerroResult<Option<String>> {
    match last_workspace(config_dir) {
        Some(root) if Path::new(&root).is_dir() => Ok(Some(root)),
        Some(_) => {
            clear(config_dir)?;
            Ok(None)
        }
        None => Ok(None),
    }
}

fn write_state(config_dir: &Path, state: &AppLocalState) -> FerroResult<()> {
    fs::create_dir_all(config_dir).map_err(|error| {
        io_error(
            "Failed to create the app config directory",
            display_path(config_dir),
            &error,
        )
    })?;
    let path = state_path(config_dir);
    let bytes = serialize_canonical(state)?;
    write_atomic(&path, &bytes, WriteMode::Replace)
        .map_err(|error| io_error("Failed to save app state", display_path(&path), &error))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use serde_json::json;

    use super::{
        active_environment, clear, last_workspace, read, remember, restore, set_active_environment,
        state_path,
    };

    #[test]
    fn remembers_and_clears_the_workspace() {
        let config = tempfile::tempdir().expect("config");
        assert_eq!(last_workspace(config.path()), None);

        remember(config.path(), r"C:\Dev\api").expect("remember");
        assert_eq!(
            last_workspace(config.path()),
            Some(r"C:\Dev\api".to_owned())
        );
        let raw = fs::read_to_string(state_path(config.path())).expect("state");
        assert_eq!(
            raw,
            "{\n  \"version\": 1,\n  \"lastWorkspace\": \"C:\\\\Dev\\\\api\"\n}\n"
        );

        clear(config.path()).expect("clear");
        assert_eq!(last_workspace(config.path()), None);
        let raw = fs::read_to_string(state_path(config.path())).expect("state");
        assert_eq!(raw, "{\n  \"version\": 1\n}\n");
    }

    #[test]
    fn missing_and_invalid_state_use_defaults() {
        let config = tempfile::tempdir().expect("config");
        assert_eq!(read(config.path()), super::AppLocalState::default());
        fs::write(state_path(config.path()), b"not json").expect("write");
        assert_eq!(read(config.path()), super::AppLocalState::default());
        assert_eq!(last_workspace(config.path()), None);
    }

    #[test]
    fn restore_clears_a_stale_workspace() {
        let config = tempfile::tempdir().expect("config");
        remember(config.path(), r"C:\Dev\does-not-exist").expect("remember");
        assert_eq!(restore(config.path()).expect("restore"), None);
        let state = read(config.path());
        assert_eq!(state.last_workspace, None);
    }

    #[test]
    fn restore_returns_an_existing_workspace() {
        let config = tempfile::tempdir().expect("config");
        let workspace = tempfile::tempdir().expect("workspace");
        let root = workspace.path().to_string_lossy().into_owned();
        remember(config.path(), &root).expect("remember");
        assert_eq!(restore(config.path()).expect("restore"), Some(root));
    }

    #[test]
    fn last_workspace_must_be_a_string() {
        let config = tempfile::tempdir().expect("config");
        fs::write(
            state_path(config.path()),
            serde_json::to_vec(&json!({ "version": 1, "lastWorkspace": 7 })).expect("json"),
        )
        .expect("write");
        assert_eq!(last_workspace(config.path()), None);
    }

    #[test]
    fn active_environments_survive_remember_and_clear() {
        let config = tempfile::tempdir().expect("config");
        set_active_environment(config.path(), r"C:\Dev\api", Some("staging")).expect("activate");
        assert_eq!(
            active_environment(config.path(), r"C:\Dev\api"),
            Some("staging".to_owned())
        );
        let raw = fs::read_to_string(state_path(config.path())).expect("state");
        assert_eq!(
            raw,
            "{\n  \"version\": 1,\n  \"activeEnvironments\": {\n    \"C:\\\\Dev\\\\api\": \"staging\"\n  }\n}\n"
        );

        remember(config.path(), r"C:\Dev\api").expect("remember");
        assert_eq!(
            active_environment(config.path(), r"C:\Dev\api"),
            Some("staging".to_owned())
        );

        clear(config.path()).expect("clear");
        assert_eq!(last_workspace(config.path()), None);
        assert_eq!(
            active_environment(config.path(), r"C:\Dev\api"),
            Some("staging".to_owned())
        );

        set_active_environment(config.path(), r"C:\Dev\api", None).expect("clear active");
        assert_eq!(active_environment(config.path(), r"C:\Dev\api"), None);
        let raw = fs::read_to_string(state_path(config.path())).expect("state");
        assert_eq!(raw, "{\n  \"version\": 1\n}\n");
    }
}
