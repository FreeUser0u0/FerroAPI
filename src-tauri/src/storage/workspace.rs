//! Workspace metadata lifecycle and the runtime workspace handle.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::request::RequestFile;
use crate::models::workspace::{
    CreatedFolder, LoadedRequest, SavedRequest, WorkspaceChanged, WorkspaceFile, WorkspaceInfo,
    WorkspaceTree,
};

use super::atomic::{self, WriteMode};
use super::guard::WorkspaceGuard;
use super::request;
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
    /// Whether `.ferroapi/` was created by this call.
    pub initialized: bool,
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
    let name = workspace_file
        .name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .unwrap_or(folder_name);

    Ok(PreparedWorkspace {
        root,
        display_root,
        name,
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
    pub fn tree(&self, name: &str) -> FerroResult<WorkspaceTree> {
        let outcome = tree::scan(self.guard.root())?;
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
}

/// Open workspace together with its recursive watcher.
pub struct Workspace {
    files: WorkspaceFiles,
    name: String,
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
            _watcher: watcher,
        };
        Ok((workspace, info))
    }

    /// Scan the workspace from disk.
    pub fn tree(&self) -> FerroResult<WorkspaceTree> {
        self.files.tree(&self.name)
    }

    /// Filesystem operations for this workspace.
    pub fn files(&self) -> &WorkspaceFiles {
        &self.files
    }

    /// Workspace display name.
    pub fn name(&self) -> &str {
        &self.name
    }
}
