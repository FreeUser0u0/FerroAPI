//! Read-only workspace discovery, metadata and target resolution.

use std::fmt;
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::environment::EnvironmentSummary;
use crate::models::workspace::{LoadedRequest, NodeKind, TreeNode, WorkspaceTree};
use crate::storage::workspace::{WorkspaceFiles, WorkspaceMetadata, read_metadata};
use crate::storage::{
    EnvironmentStore, display_path, io_error, is_request_file_name, path_not_allowed, scan_tree,
};

use super::environment::{ResolvedEnvironment, VariableOverride, resolve_environment};

/// How the workspace root was chosen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkspaceOrigin {
    /// An explicit `--workspace` folder or direct open.
    Explicit,
    /// The nearest ancestor with `.ferroapi/workspace.json`.
    Marker,
    /// Fallback to the current folder when no marker exists.
    CwdFallback,
}

/// The validated target of a run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceTarget {
    /// Workspace-relative request file path with `/` separators.
    Request(String),
    /// Workspace-relative folder path; an empty string means the whole workspace.
    Folder(String),
}

/// A read-only view of one workspace.
///
/// Opening or discovering a workspace never creates `.ferroapi/`, never writes
/// metadata or environment files and never starts a watcher.
#[derive(Clone)]
pub struct WorkspaceContext {
    inner: Arc<WorkspaceInner>,
}

struct WorkspaceInner {
    files: WorkspaceFiles,
    name: String,
    metadata: Option<WorkspaceMetadata>,
    origin: WorkspaceOrigin,
    target_base: PathBuf,
    working_dir: Option<PathBuf>,
}

impl fmt::Debug for WorkspaceContext {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("WorkspaceContext")
            .field("root", &self.root())
            .field("name", &self.name())
            .field("origin", &self.origin())
            .field("default_environment", &self.default_environment())
            .finish()
    }
}

impl WorkspaceContext {
    /// Open an explicit workspace folder. Targets resolve relative to its root.
    pub fn open(path: &Path) -> FerroResult<Self> {
        let files = WorkspaceFiles::new(path)?;
        let root = files.guard().root().to_path_buf();
        Self::from_files(files, WorkspaceOrigin::Explicit, root, None)
    }

    /// Discover a workspace from `--workspace` or by walking up from `cwd`.
    ///
    /// An explicit folder wins. Otherwise the nearest ancestor containing a
    /// regular `.ferroapi/workspace.json` is used; unsafe or malformed metadata
    /// encountered on the walk is an error. Without a marker, `cwd` is used
    /// only when `allow_cwd_fallback` is set.
    pub fn discover(
        explicit: Option<&Path>,
        cwd: &Path,
        allow_cwd_fallback: bool,
    ) -> FerroResult<Self> {
        if let Some(path) = explicit {
            return Self::open(path);
        }
        let cwd = canonical_cwd(cwd)?;
        let mut current = Some(cwd.as_path());
        while let Some(directory) = current {
            if read_metadata(directory)?.is_some() {
                let files = WorkspaceFiles::new(directory)?;
                return Self::from_files(files, WorkspaceOrigin::Marker, cwd.clone(), Some(cwd));
            }
            current = directory.parent();
        }
        if !allow_cwd_fallback {
            return Err(FerroError::new(
                ErrorCode::NoWorkspace,
                "No FerroAPI workspace was found",
            )
            .with_detail(
                "Open a folder with a .ferroapi/workspace.json marker or pass --workspace <DIR>",
            ));
        }
        let files = WorkspaceFiles::new(&cwd)?;
        let root = files.guard().root().to_path_buf();
        Self::from_files(files, WorkspaceOrigin::CwdFallback, root, Some(cwd))
    }

    fn from_files(
        files: WorkspaceFiles,
        origin: WorkspaceOrigin,
        target_base: PathBuf,
        working_dir: Option<PathBuf>,
    ) -> FerroResult<Self> {
        let root = files.guard().root().to_path_buf();
        let metadata = read_metadata(&root)?;
        let name = metadata
            .as_ref()
            .and_then(|metadata| metadata.name.clone())
            .unwrap_or_else(|| folder_name(&root));
        Ok(Self {
            inner: Arc::new(WorkspaceInner {
                files,
                name,
                metadata,
                origin,
                target_base,
                working_dir,
            }),
        })
    }

    /// Canonical workspace root.
    pub fn root(&self) -> &Path {
        self.inner.files.guard().root()
    }

    /// Workspace display name.
    pub fn name(&self) -> &str {
        &self.inner.name
    }

    /// How this workspace was chosen.
    pub fn origin(&self) -> WorkspaceOrigin {
        self.inner.origin
    }

    /// Tracked default environment from `workspace.json`, when set.
    pub fn default_environment(&self) -> Option<&str> {
        self.inner
            .metadata
            .as_ref()
            .and_then(|metadata| metadata.default_environment.as_deref())
    }

    /// Parsed workspace metadata, when `.ferroapi/workspace.json` exists.
    pub fn metadata(&self) -> Option<&WorkspaceMetadata> {
        self.inner.metadata.as_ref()
    }

    /// Canonical current folder used for relative target resolution, if any.
    pub fn working_dir(&self) -> Option<&Path> {
        self.inner.working_dir.as_deref()
    }

    /// Read-only filesystem handle for this workspace.
    pub fn files(&self) -> &WorkspaceFiles {
        &self.inner.files
    }

    /// Scan the workspace tree from disk.
    pub fn tree(&self, include_empty: bool) -> FerroResult<WorkspaceTree> {
        self.inner.files.tree(&self.inner.name, include_empty)
    }

    /// Load one workspace-relative request file.
    pub fn load_request(&self, relative: &str) -> FerroResult<LoadedRequest> {
        self.inner.files.load(relative)
    }

    /// Environment store for this workspace.
    pub fn environment_store(&self) -> FerroResult<EnvironmentStore> {
        EnvironmentStore::new(self.root())
    }

    /// List environments without reading the desktop remembered selection.
    pub fn list_environments(&self) -> FerroResult<Vec<EnvironmentSummary>> {
        self.environment_store()?.list()
    }

    /// Resolve the effective environment and variable overrides for a run.
    pub fn resolve_environment(
        &self,
        explicit: Option<&str>,
        overrides: &[VariableOverride],
    ) -> FerroResult<ResolvedEnvironment> {
        let store = self.environment_store()?;
        resolve_environment(&store, self.default_environment(), explicit, overrides)
    }

    /// Resolve and validate a request file or folder target.
    pub fn resolve_target(&self, target: &str) -> FerroResult<WorkspaceTarget> {
        if target.trim().is_empty() {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "Enter a request file or folder to run",
            ));
        }
        let path = Path::new(target);
        if path.is_absolute() {
            self.resolve_absolute_target(path, target)
        } else {
            self.resolve_relative_target(path, target)
        }
    }

    /// Ordered request paths in a folder target, using workspace-tree order.
    ///
    /// Folders come before requests at each level and names sort
    /// case-insensitively. An empty folder string means the whole workspace.
    pub fn request_paths_in_folder(&self, folder: &str) -> FerroResult<Vec<String>> {
        let guard = self.inner.files.guard();
        let (directory, prefix) = if folder.is_empty() {
            (guard.root().to_path_buf(), String::new())
        } else {
            let resolved = guard.resolve_existing(folder)?;
            let metadata = fs::metadata(&resolved)
                .map_err(|error| io_error("Failed to inspect the target folder", folder, &error))?;
            if !metadata.is_dir() {
                return Err(path_not_allowed("Target is not a folder").with_path(folder));
            }
            let prefix = guard.relative_from(&resolved)?;
            (resolved, prefix)
        };
        let outcome = scan_tree(&directory, false)?;
        let mut paths = Vec::new();
        collect_request_paths(&outcome.nodes, &prefix, &mut paths);
        Ok(paths)
    }

    fn resolve_relative_target(&self, path: &Path, raw: &str) -> FerroResult<WorkspaceTarget> {
        let guard = self.inner.files.guard();
        let base = guard.relative_from(&self.inner.target_base)?;
        let mut segments: Vec<String> = if base.is_empty() {
            Vec::new()
        } else {
            base.split('/').map(str::to_owned).collect()
        };
        for component in path.components() {
            match component {
                Component::CurDir => {}
                Component::Normal(value) => {
                    let text = value
                        .to_str()
                        .ok_or_else(|| path_not_allowed("Target path is not valid UTF-8"))?;
                    segments.push(text.to_owned());
                }
                Component::ParentDir => {
                    if segments.pop().is_none() {
                        return Err(path_not_allowed("Target escapes the workspace")
                            .with_path(raw.to_owned()));
                    }
                }
                Component::RootDir | Component::Prefix(_) => {
                    return Err(path_not_allowed("Target must be inside the workspace")
                        .with_path(raw.to_owned()));
                }
            }
        }
        let relative = segments.join("/");
        if relative.is_empty() {
            return Ok(WorkspaceTarget::Folder(String::new()));
        }
        self.classify_relative(&relative)
    }

    fn resolve_absolute_target(&self, path: &Path, raw: &str) -> FerroResult<WorkspaceTarget> {
        let guard = self.inner.files.guard();
        let mut current = PathBuf::new();
        for component in path.components() {
            match component {
                Component::Prefix(prefix) => current.push(prefix.as_os_str()),
                Component::RootDir => current.push(component.as_os_str()),
                Component::CurDir => {}
                Component::ParentDir => {
                    return Err(
                        path_not_allowed("Target must not contain '..'").with_path(raw.to_owned())
                    );
                }
                Component::Normal(value) => {
                    current.push(value);
                    match fs::symlink_metadata(&current) {
                        Ok(metadata) if metadata.file_type().is_symlink() => {
                            return Err(path_not_allowed("Target must not use symbolic links")
                                .with_path(raw.to_owned()));
                        }
                        Ok(_) => {}
                        Err(error) if error.kind() == ErrorKind::NotFound => {
                            return Err(FerroError::new(
                                ErrorCode::NotFound,
                                "Target was not found",
                            )
                            .with_path(raw.to_owned()));
                        }
                        Err(error) => {
                            return Err(io_error("Failed to inspect the target", raw, &error));
                        }
                    }
                }
            }
        }
        let canonical = fs::canonicalize(&current).map_err(|error| match error.kind() {
            ErrorKind::NotFound => FerroError::new(ErrorCode::NotFound, "Target was not found")
                .with_path(raw.to_owned()),
            _ => io_error("Failed to resolve the target", raw, &error),
        })?;
        if !canonical.starts_with(guard.root()) {
            return Err(
                path_not_allowed("Target is outside the workspace").with_path(raw.to_owned())
            );
        }
        let relative = guard.relative_from(&canonical)?;
        if relative.is_empty() {
            return Ok(WorkspaceTarget::Folder(String::new()));
        }
        self.classify_existing(&canonical, &relative)
    }

    fn classify_relative(&self, relative: &str) -> FerroResult<WorkspaceTarget> {
        let resolved = self.inner.files.guard().resolve_existing(relative)?;
        self.classify_existing(&resolved, relative)
    }

    fn classify_existing(&self, resolved: &Path, label: &str) -> FerroResult<WorkspaceTarget> {
        let guard = self.inner.files.guard();
        let metadata = fs::metadata(resolved)
            .map_err(|error| io_error("Failed to inspect the target", label, &error))?;
        let relative = guard.relative_from(resolved)?;
        if metadata.is_dir() {
            Ok(WorkspaceTarget::Folder(relative))
        } else if metadata.is_file() {
            let file_name = resolved
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or_default();
            if !is_request_file_name(file_name) {
                return Err(
                    path_not_allowed("Only files ending in .ferro.json are request files")
                        .with_path(relative),
                );
            }
            Ok(WorkspaceTarget::Request(relative))
        } else {
            Err(path_not_allowed("Target must be a request file or folder").with_path(relative))
        }
    }
}

fn canonical_cwd(cwd: &Path) -> FerroResult<PathBuf> {
    let canonical = fs::canonicalize(cwd).map_err(|error| match error.kind() {
        ErrorKind::NotFound => {
            FerroError::new(ErrorCode::NotFound, "The current folder does not exist")
                .with_path(display_path(cwd))
        }
        _ => io_error(
            "Failed to open the current folder",
            display_path(cwd),
            &error,
        ),
    })?;
    let metadata = fs::metadata(&canonical).map_err(|error| {
        io_error(
            "Failed to inspect the current folder",
            display_path(&canonical),
            &error,
        )
    })?;
    if !metadata.is_dir() {
        return Err(path_not_allowed("The current folder is not a directory")
            .with_path(display_path(&canonical)));
    }
    Ok(canonical)
}

fn folder_name(root: &Path) -> String {
    root.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| display_path(root))
}

fn collect_request_paths(nodes: &[TreeNode], prefix: &str, paths: &mut Vec<String>) {
    for node in nodes {
        match node.kind {
            NodeKind::Folder => collect_request_paths(&node.children, prefix, paths),
            NodeKind::Request => {
                let path = if prefix.is_empty() {
                    node.path.clone()
                } else {
                    format!("{prefix}/{}", node.path)
                };
                paths.push(path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    fn write_metadata(root: &Path, contents: &str) {
        let metadata_dir = root.join(".ferroapi");
        fs::create_dir_all(&metadata_dir).expect("metadata dir");
        fs::write(metadata_dir.join("workspace.json"), contents).expect("metadata file");
    }

    fn write_request(root: &Path, relative: &str, body: &str) {
        let path = root.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("parent");
        }
        fs::write(path, body).expect("request");
    }

    fn listing(root: &Path) -> Vec<String> {
        let mut entries = Vec::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(directory) = stack.pop() {
            for entry in fs::read_dir(&directory).expect("read_dir") {
                let entry = entry.expect("entry");
                let path = entry.path();
                entries.push(
                    path.strip_prefix(root)
                        .expect("relative")
                        .to_string_lossy()
                        .replace('\\', "/"),
                );
                if entry.file_type().expect("file type").is_dir() {
                    stack.push(path);
                }
            }
        }
        entries.sort();
        entries
    }

    #[test]
    fn discover_finds_nearest_marker_from_a_subfolder_without_mutating_disk() {
        let directory = tempfile::tempdir().expect("workspace");
        let root = directory.path();
        write_metadata(
            root,
            r#"{"version":1,"name":"Tracked Name","defaultEnvironment":"dev"}"#,
        );
        fs::create_dir_all(root.join("api/v1")).expect("cwd");
        let before = listing(root);

        let cwd = root.join("api/v1");
        let context = WorkspaceContext::discover(None, &cwd, true).expect("discover");
        assert_eq!(context.origin(), WorkspaceOrigin::Marker);
        assert_eq!(
            context.root(),
            fs::canonicalize(root).expect("canonical root")
        );
        assert_eq!(context.name(), "Tracked Name");
        assert_eq!(context.default_environment(), Some("dev"));
        assert_eq!(listing(root), before, "discovery must not write files");
    }

    #[test]
    fn fallback_uses_cwd_only_when_allowed_and_creates_nothing() {
        let directory = tempfile::tempdir().expect("workspace");
        let cwd = fs::canonicalize(directory.path()).expect("canonical cwd");
        let before = listing(directory.path());

        let error = WorkspaceContext::discover(None, &cwd, false).expect_err("marker required");
        assert_eq!(error.code, ErrorCode::NoWorkspace);

        let context = WorkspaceContext::discover(None, &cwd, true).expect("fallback");
        assert_eq!(context.origin(), WorkspaceOrigin::CwdFallback);
        assert_eq!(context.root(), cwd.as_path());
        assert_eq!(context.default_environment(), None);
        assert_eq!(listing(directory.path()), before, "no .ferroapi created");
    }

    #[test]
    fn explicit_workspace_wins_over_a_marker_in_cwd() {
        let explicit = tempfile::tempdir().expect("explicit");
        let marker = tempfile::tempdir().expect("marker");
        write_metadata(explicit.path(), r#"{"version":1,"name":"Explicit"}"#);
        write_metadata(marker.path(), r#"{"version":1,"name":"Marker"}"#);
        write_request(explicit.path(), "only-explicit.ferro.json", "{}");

        let context = WorkspaceContext::discover(Some(explicit.path()), marker.path(), true)
            .expect("discover");
        assert_eq!(context.origin(), WorkspaceOrigin::Explicit);
        assert_eq!(context.name(), "Explicit");
        assert_eq!(
            context
                .resolve_target("only-explicit.ferro.json")
                .expect("target"),
            WorkspaceTarget::Request("only-explicit.ferro.json".to_owned())
        );
    }

    #[test]
    fn malformed_or_unsafe_metadata_is_an_error_when_discovered() {
        let directory = tempfile::tempdir().expect("workspace");
        write_metadata(directory.path(), "{ not json");
        let error = WorkspaceContext::discover(None, directory.path(), true)
            .expect_err("malformed metadata must error");
        assert_eq!(error.code, ErrorCode::Parse);

        let other = tempfile::tempdir().expect("workspace");
        fs::write(other.path().join(".ferroapi"), b"file").expect("metadata file collision");
        let error = WorkspaceContext::discover(None, other.path(), true)
            .expect_err("unsafe metadata must error");
        assert_eq!(error.code, ErrorCode::PathNotAllowed);

        let third = tempfile::tempdir().expect("workspace");
        fs::create_dir_all(third.path().join(".ferroapi/workspace.json")).expect("dir collision");
        let error = WorkspaceContext::discover(None, third.path(), true)
            .expect_err("non-file metadata must error");
        assert_eq!(error.code, ErrorCode::PathNotAllowed);
    }

    #[test]
    fn open_reads_metadata_read_only_and_falls_back_to_folder_name() {
        let directory = tempfile::tempdir().expect("workspace");
        let folder = directory.path().join("Plain Folder");
        fs::create_dir_all(&folder).expect("folder");
        let context = WorkspaceContext::open(&folder).expect("open");
        assert_eq!(context.name(), "Plain Folder");
        assert_eq!(context.metadata(), None);
        assert!(!folder.join(".ferroapi").exists());

        write_metadata(&folder, r#"{"version":1,"name":"  Trimmed  "}"#);
        let metadata = read_metadata(&folder).expect("metadata").expect("present");
        assert_eq!(metadata.name.as_deref(), Some("Trimmed"));
        let context = WorkspaceContext::open(&folder).expect("open with metadata");
        assert_eq!(context.name(), "Trimmed");
    }

    #[test]
    fn resolves_relative_absolute_and_dot_targets() {
        let directory = tempfile::tempdir().expect("workspace");
        let root = directory.path();
        write_metadata(root, r#"{"version":1}"#);
        write_request(root, "requests/users.ferro.json", "{}");
        fs::create_dir_all(root.join("empty")).expect("empty folder");
        fs::write(root.join("notes.txt"), b"notes").expect("notes");

        let context = WorkspaceContext::open(root).expect("open");
        assert_eq!(
            context.resolve_target(".").expect("dot"),
            WorkspaceTarget::Folder(String::new())
        );
        assert_eq!(
            context
                .resolve_target("requests/users.ferro.json")
                .expect("request"),
            WorkspaceTarget::Request("requests/users.ferro.json".to_owned())
        );
        assert_eq!(
            context.resolve_target("requests").expect("folder"),
            WorkspaceTarget::Folder("requests".to_owned())
        );
        assert_eq!(
            context
                .resolve_target("requests/../requests/users.ferro.json")
                .expect("normalized"),
            WorkspaceTarget::Request("requests/users.ferro.json".to_owned())
        );
        let absolute = root.join("requests/users.ferro.json");
        assert_eq!(
            context
                .resolve_target(&absolute.to_string_lossy())
                .expect("absolute"),
            WorkspaceTarget::Request("requests/users.ferro.json".to_owned())
        );

        for target in [
            "../outside.ferro.json",
            "..",
            "notes.txt",
            "missing.ferro.json",
            ".ferroapi/workspace.json",
            "requests/../../escape",
            "",
        ] {
            assert!(
                context.resolve_target(target).is_err(),
                "target must be rejected: {target}"
            );
        }
        let outside = tempfile::tempdir().expect("outside");
        let outside_file = outside.path().join("outside.ferro.json");
        fs::write(&outside_file, b"{}").expect("outside request");
        let absolute_outside = outside_file.to_string_lossy().into_owned();
        let error = context
            .resolve_target(&absolute_outside)
            .expect_err("outside absolute target must be rejected");
        assert_eq!(error.code, ErrorCode::PathNotAllowed);
    }

    #[test]
    fn marker_discovery_resolves_targets_relative_to_cwd_inside_the_root() {
        let directory = tempfile::tempdir().expect("workspace");
        let root = directory.path();
        write_metadata(root, r#"{"version":1}"#);
        write_request(root, "sub/here.ferro.json", "{}");
        write_request(root, "top.ferro.json", "{}");
        let cwd = root.join("sub");

        let context = WorkspaceContext::discover(None, &cwd, true).expect("discover");
        assert_eq!(
            context.resolve_target("here.ferro.json").expect("in cwd"),
            WorkspaceTarget::Request("sub/here.ferro.json".to_owned())
        );
        assert_eq!(
            context
                .resolve_target("../top.ferro.json")
                .expect("parent inside root"),
            WorkspaceTarget::Request("top.ferro.json".to_owned())
        );
        let error = context
            .resolve_target("../../escape.ferro.json")
            .expect_err("escape must fail");
        assert_eq!(error.code, ErrorCode::PathNotAllowed);
    }

    #[test]
    fn folder_requests_follow_workspace_tree_order() {
        let directory = tempfile::tempdir().expect("workspace");
        let root = directory.path();
        write_metadata(root, r#"{"version":1}"#);
        write_request(root, "zeta/z.ferro.json", "{}");
        write_request(root, "Alpha/Sub/a.ferro.json", "{}");
        write_request(root, "Alpha/b.ferro.json", "{}");
        write_request(root, "banana.ferro.json", "{}");
        write_request(root, "Apple.ferro.json", "{}");
        fs::write(root.join("ignore.txt"), b"x").expect("text");
        fs::create_dir_all(root.join("empty")).expect("empty");

        let context = WorkspaceContext::open(root).expect("open");
        assert_eq!(
            context
                .request_paths_in_folder("")
                .expect("workspace order"),
            vec![
                "Alpha/Sub/a.ferro.json",
                "Alpha/b.ferro.json",
                "zeta/z.ferro.json",
                "Apple.ferro.json",
                "banana.ferro.json",
            ]
        );
        assert_eq!(
            context
                .request_paths_in_folder("Alpha")
                .expect("folder order"),
            vec!["Alpha/Sub/a.ferro.json", "Alpha/b.ferro.json"]
        );
        assert!(
            context
                .request_paths_in_folder("empty")
                .expect("empty folder")
                .is_empty()
        );
    }

    #[cfg(windows)]
    #[test]
    fn rejects_symlink_targets() {
        let directory = tempfile::tempdir().expect("workspace");
        let outside = tempfile::tempdir().expect("outside");
        write_metadata(directory.path(), r#"{"version":1}"#);
        let target = outside.path().join("secret.ferro.json");
        fs::write(&target, b"{}").expect("target");
        let link = directory.path().join("link.ferro.json");
        if std::os::windows::fs::symlink_file(&target, &link).is_err() {
            return;
        }
        let context = WorkspaceContext::open(directory.path()).expect("open");
        let error = context
            .resolve_target("link.ferro.json")
            .expect_err("symlink must be rejected");
        assert_eq!(error.code, ErrorCode::PathNotAllowed);
        let absolute = link.to_string_lossy().into_owned();
        assert!(context.resolve_target(&absolute).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_targets() {
        let directory = tempfile::tempdir().expect("workspace");
        let outside = tempfile::tempdir().expect("outside");
        write_metadata(directory.path(), r#"{"version":1}"#);
        let target = outside.path().join("secret.ferro.json");
        fs::write(&target, b"{}").expect("target");
        let link = directory.path().join("link.ferro.json");
        std::os::unix::fs::symlink(&target, &link).expect("symlink");
        let context = WorkspaceContext::open(directory.path()).expect("open");
        let error = context
            .resolve_target("link.ferro.json")
            .expect_err("symlink must be rejected");
        assert_eq!(error.code, ErrorCode::PathNotAllowed);
        let absolute = link.to_string_lossy().into_owned();
        assert!(context.resolve_target(&absolute).is_err());
    }
}
