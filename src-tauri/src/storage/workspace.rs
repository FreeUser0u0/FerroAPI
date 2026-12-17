//! Workspace metadata lifecycle and the runtime workspace handle.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::environment::{EnvironmentList, EnvironmentSummary};
use crate::models::request::RequestFile;
use crate::models::workspace::{
    CreatedFolder, EntryChange, LoadedRequest, SavedRequest, WorkspaceChanged, WorkspaceFile,
    WorkspaceFileRef, WorkspaceInfo, WorkspaceTree,
};
use crate::template::VariableValues;

use super::atomic::{self, WriteMode};
use super::entry;
use super::environment::EnvironmentStore;
use super::guard::WorkspaceGuard;
use super::request;
use super::state;
use super::tree;
use super::watcher::{EchoSuppression, WorkspaceWatcher};
use super::{
    ECHO_WINDOW, METADATA_DIR, METADATA_FILE, METADATA_GITIGNORE, METADATA_GITIGNORE_CONTENTS,
    display_path, io_error, now_millis, path_not_allowed,
};

/// Result of preparing a workspace folder before the watcher starts.
#[derive(Debug, Clone)]
pub struct PreparedWorkspace {
    /// Canonical workspace root.
    pub root: PathBuf,
    /// Root formatted for the UI and app-local state.
    pub display_root: String,
    /// Tracked workspace name, or the folder name.
    pub name: String,
    /// Tracked default environment from `workspace.json`, when set.
    pub default_environment: Option<String>,
    /// Whether `.ferroapi/` was created by this call.
    pub initialized: bool,
}

/// Read-only view of tracked workspace metadata.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct WorkspaceMetadata {
    /// Trimmed `name` from `.ferroapi/workspace.json`.
    pub name: Option<String>,
    /// Trimmed `defaultEnvironment` from `.ferroapi/workspace.json`.
    pub default_environment: Option<String>,
}

impl WorkspaceMetadata {
    fn from_file(file: &WorkspaceFile) -> Self {
        let name = file
            .name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_owned);
        let default_environment = file
            .default_environment
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_owned);
        Self {
            name,
            default_environment,
        }
    }
}

/// Read `.ferroapi/workspace.json` without creating or modifying anything.
///
/// Returns `None` when the metadata folder or file is missing. Unsafe or
/// malformed metadata (a symlink, a non-file target or invalid JSON) is an error.
pub fn read_metadata(root: &Path) -> FerroResult<Option<WorkspaceMetadata>> {
    let metadata_dir = root.join(METADATA_DIR);
    match fs::symlink_metadata(&metadata_dir) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(
                    path_not_allowed("Workspace metadata path is not a directory")
                        .with_path(display_path(&metadata_dir)),
                );
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(io_error(
                "Failed to inspect the workspace metadata folder",
                display_path(&metadata_dir),
                &error,
            ));
        }
    }
    let workspace_path = metadata_dir.join(METADATA_FILE);
    match fs::symlink_metadata(&workspace_path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return Err(
                    path_not_allowed("Workspace metadata file is not a regular file")
                        .with_path(display_path(&workspace_path)),
                );
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(io_error(
                "Failed to inspect the workspace metadata file",
                display_path(&workspace_path),
                &error,
            ));
        }
    }
    let file = read_workspace_file(&workspace_path)?;
    Ok(Some(WorkspaceMetadata::from_file(&file)))
}

/// Create the tracked metadata when missing and read the workspace name.
pub fn prepare(path: &Path) -> FerroResult<PreparedWorkspace> {
    let guard = WorkspaceGuard::new(path)?;
    let root = guard.root().to_path_buf();
    let display_root = guard.display_root();
    let metadata_dir = root.join(METADATA_DIR);
    let initialized = match fs::symlink_metadata(&metadata_dir) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(
                    path_not_allowed("Workspace metadata path is not a directory")
                        .with_path(display_path(&metadata_dir)),
                );
            }
            false
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            fs::create_dir(&metadata_dir).map_err(|error| {
                io_error(
                    "Failed to create the workspace metadata folder",
                    display_path(&metadata_dir),
                    &error,
                )
            })?;
            true
        }
        Err(error) => {
            return Err(io_error(
                "Failed to inspect the workspace metadata folder",
                display_path(&metadata_dir),
                &error,
            ));
        }
    };

    let workspace_path = metadata_dir.join(METADATA_FILE);
    let workspace_file = match fs::symlink_metadata(&workspace_path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return Err(
                    path_not_allowed("Workspace metadata file is not a regular file")
                        .with_path(display_path(&workspace_path)),
                );
            }
            read_workspace_file(&workspace_path)?
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            let bytes = atomic::serialize_canonical(&WorkspaceFile::default())?;
            atomic::write_atomic(&workspace_path, &bytes, WriteMode::Replace).map_err(|error| {
                io_error(
                    "Failed to create the workspace metadata file",
                    display_path(&workspace_path),
                    &error,
                )
            })?;
            WorkspaceFile::default()
        }
        Err(error) => {
            return Err(io_error(
                "Failed to inspect the workspace metadata file",
                display_path(&workspace_path),
                &error,
            ));
        }
    };

    let gitignore_path = metadata_dir.join(METADATA_GITIGNORE);
    match fs::symlink_metadata(&gitignore_path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return Err(path_not_allowed(
                    "Workspace metadata ignore file is not a regular file",
                )
                .with_path(display_path(&gitignore_path)));
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            atomic::write_atomic(
                &gitignore_path,
                METADATA_GITIGNORE_CONTENTS.as_bytes(),
                WriteMode::Replace,
            )
            .map_err(|error| {
                io_error(
                    "Failed to create the workspace metadata ignore file",
                    display_path(&gitignore_path),
                    &error,
                )
            })?;
        }
        Err(error) => {
            return Err(io_error(
                "Failed to inspect the workspace metadata ignore file",
                display_path(&gitignore_path),
                &error,
            ));
        }
    }

    let folder_name = root
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| display_root.clone());
    let metadata = WorkspaceMetadata::from_file(&workspace_file);

    Ok(PreparedWorkspace {
        root,
        display_root,
        name: metadata.name.unwrap_or(folder_name),
        default_environment: metadata.default_environment,
        initialized,
    })
}

fn read_workspace_file(path: &Path) -> FerroResult<WorkspaceFile> {
    let bytes = fs::read(path).map_err(|error| {
        io_error(
            "Failed to read the workspace metadata file",
            display_path(path),
            &error,
        )
    })?;
    serde_json::from_slice(&bytes).map_err(|error| {
        FerroError::new(ErrorCode::Parse, "Workspace metadata is not valid JSON")
            .with_detail(error.to_string())
            .with_path(display_path(path))
    })
}

/// Filesystem operations for one prepared workspace.
pub struct WorkspaceFiles {
    guard: WorkspaceGuard,
    suppression: Arc<EchoSuppression>,
}

impl WorkspaceFiles {
    /// Create the filesystem service for a canonical workspace root.
    pub fn new(root: &Path) -> FerroResult<Self> {
        let guard = WorkspaceGuard::new(root)?;
        let suppression = Arc::new(EchoSuppression::new(
            guard.root().to_path_buf(),
            ECHO_WINDOW,
        ));
        Ok(Self { guard, suppression })
    }

    /// Path guard used by this workspace.
    pub fn guard(&self) -> &WorkspaceGuard {
        &self.guard
    }

    /// Shared echo-suppression map.
    pub fn suppression(&self) -> Arc<EchoSuppression> {
        Arc::clone(&self.suppression)
    }

    /// Scan the workspace from disk.
    pub fn tree(&self, name: &str, include_empty: bool) -> FerroResult<WorkspaceTree> {
        let outcome = tree::scan(self.guard.root(), include_empty)?;
        Ok(WorkspaceTree {
            root: self.guard.display_root(),
            name: name.to_owned(),
            nodes: outcome.nodes,
            request_count: outcome.request_count,
            scanned_at: now_millis(),
        })
    }

    /// Load a request file.
    pub fn load(&self, path: &str) -> FerroResult<LoadedRequest> {
        request::load(&self.guard, path)
    }

    /// Save an existing request file.
    pub fn save(
        &self,
        path: &str,
        request: &RequestFile,
        base_hash: &str,
        force: bool,
    ) -> FerroResult<SavedRequest> {
        request::save(
            &self.guard,
            &self.suppression,
            path,
            request,
            base_hash,
            force,
        )
    }

    /// Create a request file in an existing folder.
    ///
    /// An empty folder targets the workspace root.
    pub fn create_request(
        &self,
        folder: &str,
        name: &str,
        request: &RequestFile,
    ) -> FerroResult<SavedRequest> {
        request::create_request(&self.guard, &self.suppression, folder, name, request)
    }

    /// Create a folder under an existing parent.
    ///
    /// An empty parent targets the workspace root.
    pub fn create_folder(&self, parent: &str, name: &str) -> FerroResult<CreatedFolder> {
        request::create_folder(&self.guard, parent, name)
    }

    /// Move an entry to the Recycle Bin.
    pub fn delete(&self, path: &str) -> FerroResult<()> {
        request::delete(&self.guard, &self.suppression, path)
    }

    /// Rename a request or folder.
    pub fn rename(&self, path: &str, name: &str) -> FerroResult<EntryChange> {
        entry::rename(&self.guard, &self.suppression, path, name)
    }

    /// Move a request or folder to another folder.
    pub fn move_entry(&self, path: &str, destination: &str) -> FerroResult<EntryChange> {
        entry::move_entry(&self.guard, &self.suppression, path, destination)
    }

    /// Duplicate a request or folder.
    pub fn duplicate(&self, path: &str, name: Option<&str>) -> FerroResult<EntryChange> {
        entry::duplicate(&self.guard, &self.suppression, path, name)
    }

    /// Validate an absolute path chosen by the user and return its workspace form.
    pub fn relativize(&self, path: &Path) -> FerroResult<WorkspaceFileRef> {
        let metadata = fs::symlink_metadata(path).map_err(|error| {
            crate::storage::io_error(
                "Failed to inspect the chosen file",
                path.to_string_lossy(),
                &error,
            )
        })?;
        if metadata.file_type().is_symlink() {
            return Err(crate::storage::path_not_allowed(
                "Symbolic links cannot be used as request body files",
            ));
        }
        if !metadata.is_file() {
            return Err(crate::storage::path_not_allowed(
                "Choose a regular file for the request body",
            ));
        }
        if metadata.len() > crate::http::client::MAX_FILE_BODY_BYTES {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "The request body file is too large",
            )
            .with_detail("Limit: 1 GiB"));
        }
        let canonical = fs::canonicalize(path).map_err(|error| {
            crate::storage::io_error(
                "Failed to resolve the chosen file",
                path.to_string_lossy(),
                &error,
            )
        })?;
        if !canonical.starts_with(self.guard.root()) {
            return Err(crate::storage::path_not_allowed(
                "Choose a file inside the workspace",
            ));
        }
        let relative = self.guard.relative_from(&canonical)?;
        if relative.split('/').any(|segment| segment.starts_with('.')) {
            return Err(crate::storage::path_not_allowed(
                "Request body files cannot come from hidden folders",
            ));
        }
        let name = canonical
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| crate::storage::path_not_allowed("The file name is not valid UTF-8"))?
            .to_owned();
        let mime = mime_guess::from_path(&canonical)
            .first_or_octet_stream()
            .to_string();
        Ok(WorkspaceFileRef {
            relative,
            name,
            size: metadata.len(),
            mime,
        })
    }
}

/// Open workspace together with its recursive watcher.
pub struct Workspace {
    files: WorkspaceFiles,
    name: String,
    default_environment: Option<String>,
    config_dir: Option<PathBuf>,
    // Ownership keeps the watcher and its worker thread alive until close.
    _watcher: WorkspaceWatcher,
}

impl Workspace {
    /// Prepare a workspace and start its watcher.
    ///
    /// Watcher failures are logged and do not fail the open; the UI can always
    /// refresh the tree manually.
    pub fn open<F>(path: &Path, sink: F) -> FerroResult<(Self, WorkspaceInfo)>
    where
        F: Fn(WorkspaceChanged) + Send + 'static,
    {
        Self::open_with_config(path, sink, None)
    }

    /// Prepare a workspace with access to the app-local state directory.
    pub fn open_with_config<F>(
        path: &Path,
        sink: F,
        config_dir: Option<&Path>,
    ) -> FerroResult<(Self, WorkspaceInfo)>
    where
        F: Fn(WorkspaceChanged) + Send + 'static,
    {
        let prepared = prepare(path)?;
        let files = WorkspaceFiles::new(&prepared.root)?;
        let watcher = WorkspaceWatcher::start(prepared.root.clone(), files.suppression(), sink);
        let info = WorkspaceInfo {
            root: prepared.display_root,
            name: prepared.name.clone(),
            initialized: prepared.initialized,
        };
        let workspace = Self {
            files,
            name: prepared.name,
            default_environment: prepared.default_environment,
            config_dir: config_dir.map(Path::to_path_buf),
            _watcher: watcher,
        };
        Ok((workspace, info))
    }

    /// Scan the workspace from disk.
    pub fn tree(&self, include_empty: bool) -> FerroResult<WorkspaceTree> {
        self.files.tree(&self.name, include_empty)
    }

    /// Filesystem operations for this workspace.
    pub fn files(&self) -> &WorkspaceFiles {
        &self.files
    }

    /// Workspace display name.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Canonical workspace root.
    pub fn root(&self) -> &Path {
        self.files.guard().root()
    }

    /// Tracked default environment, even when it does not exist.
    pub fn default_environment(&self) -> Option<&str> {
        self.default_environment.as_deref()
    }

    /// Environment store for this workspace.
    pub fn environment_store(&self) -> FerroResult<EnvironmentStore> {
        EnvironmentStore::new(self.root())
    }

    /// Mock route store for this workspace.
    pub fn mock_store(&self) -> FerroResult<crate::storage::MockStore> {
        crate::storage::MockStore::new(self.root())
    }

    /// List environments with the resolved active and default selections.
    pub fn list_environments(&self) -> FerroResult<EnvironmentList> {
        let environments = self.environment_store()?.list()?;
        let active = self.resolve_active(&environments);
        Ok(EnvironmentList {
            environments,
            active,
            default: self.default_environment.clone(),
        })
    }

    /// Active environment resolution: remembered, then tracked default, then none.
    pub fn active_environment(&self) -> FerroResult<Option<String>> {
        let environments = self.environment_store()?.list()?;
        Ok(self.resolve_active(&environments))
    }

    /// Select the environment values for a request.
    ///
    /// `requested` overrides the active environment; a missing named environment
    /// is `NOT_FOUND`.
    pub fn environment_values(
        &self,
        requested: Option<&str>,
    ) -> FerroResult<(Option<String>, VariableValues)> {
        if let Some(name) = requested {
            let (canonical, values) = self.environment_store()?.merged_enabled_values(name)?;
            return Ok((Some(canonical), values));
        }
        match self.active_environment()? {
            Some(name) => {
                let (canonical, values) = self.environment_store()?.merged_enabled_values(&name)?;
                Ok((Some(canonical), values))
            }
            None => Ok((None, VariableValues::new())),
        }
    }

    /// Activate an environment, or clear the selection with `None`.
    pub fn activate_environment(&self, name: Option<&str>) -> FerroResult<Option<String>> {
        let selected = match name {
            Some(name) => Some(self.environment_store()?.load(name)?.name),
            None => None,
        };
        if let Some(config_dir) = &self.config_dir {
            state::set_active_environment(
                config_dir,
                &self.files.guard().display_root(),
                selected.as_deref(),
            )?;
        }
        Ok(selected)
    }

    /// Delete an environment and prune its remembered active entry.
    pub fn delete_environment(&self, name: &str) -> FerroResult<()> {
        let removed = self.environment_store()?.delete(name)?;
        if let Some(config_dir) = &self.config_dir {
            let root = self.files.guard().display_root();
            let remembered = state::active_environment(config_dir, &root);
            if remembered
                .is_some_and(|remembered| remembered.to_lowercase() == removed.to_lowercase())
            {
                state::set_active_environment(config_dir, &root, None)?;
            }
        }
        Ok(())
    }

    fn resolve_active(&self, environments: &[EnvironmentSummary]) -> Option<String> {
        if let Some(config_dir) = &self.config_dir
            && let Some(remembered) =
                state::active_environment(config_dir, &self.files.guard().display_root())
            && let Some(name) = find_environment(environments, &remembered)
        {
            return Some(name);
        }
        self.default_environment
            .as_deref()
            .and_then(|default| find_environment(environments, default))
    }
}

fn find_environment(environments: &[EnvironmentSummary], candidate: &str) -> Option<String> {
    let candidate = candidate.to_lowercase();
    environments
        .iter()
        .find(|environment| environment.name.to_lowercase() == candidate)
        .map(|environment| environment.name.clone())
}
