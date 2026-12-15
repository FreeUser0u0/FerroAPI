//! Mock route files stored under `.ferroapi/mocks/`.
//!
//! A mock is `<name>.ferro-mock.json`. Every operation validates the name,
//! rejects symbolic links, caps the file at 1 MiB and writes canonical JSON
//! atomically.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::mock::{LoadedMock, MockRoute, MockSummary};

use super::atomic::{self, WriteMode};
use super::guard::WorkspaceGuard;
use super::naming::{mock_file_name, mock_name_from_file_name, sanitize_mock_name};
use super::{
    METADATA_DIR, UTF8_BOM, display_path, io_error, now_millis, path_not_allowed,
    prepare_directory, system_time_millis,
};

/// Directory that holds mock files, relative to `.ferroapi`.
pub const MOCKS_DIR: &str = "mocks";
/// Largest mock file that can be loaded or written, in bytes.
pub const MAX_MOCK_FILE_BYTES: u64 = 1024 * 1024;
/// Message used when a save is based on stale mock contents.
pub const MOCK_CONFLICT_MESSAGE: &str = "Mock changed on disk since it was loaded";
/// Message used when a create collides with an existing mock.
const CREATE_CONFLICT_MESSAGE: &str = "A mock with this name already exists";

/// Filesystem service for the mocks of one canonical workspace.
#[derive(Debug, Clone)]
pub struct MockStore {
    root: PathBuf,
}

impl MockStore {
    /// Create the store for a workspace folder.
    pub fn new(root: impl AsRef<Path>) -> FerroResult<Self> {
        let guard = WorkspaceGuard::new(root)?;
        Ok(Self {
            root: guard.root().to_path_buf(),
        })
    }

    /// Canonical workspace root.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Mocks folder, whether or not it exists yet.
    pub fn directory(&self) -> PathBuf {
        self.root.join(METADATA_DIR).join(MOCKS_DIR)
    }

    /// Validated display name for a user-provided mock name.
    pub fn canonical_name(&self, name: &str) -> FerroResult<String> {
        sanitize_mock_name(name)
    }

    /// List every readable mock, sorted case-insensitively by name.
    pub fn list(&self) -> FerroResult<Vec<MockSummary>> {
        let Some(directory) = self.mock_directory(false)? else {
            return Ok(Vec::new());
        };
        let mut summaries = Vec::new();
        for (name, path) in self.mock_files(&directory)? {
            let (mock, _) = read_route(&path, &name)?;
            summaries.push(MockSummary {
                name,
                method: mock.method,
                path: mock.path,
                status: mock.status,
                enabled: mock.enabled,
            });
        }
        summaries.sort_by(|left, right| {
            left.name
                .to_lowercase()
                .cmp(&right.name.to_lowercase())
                .then_with(|| left.name.cmp(&right.name))
        });
        Ok(summaries)
    }

    /// Load every mock for the running server, sorted by name.
    pub fn load_all(&self) -> FerroResult<Vec<(String, MockRoute)>> {
        let Some(directory) = self.mock_directory(false)? else {
            return Ok(Vec::new());
        };
        let mut routes = Vec::new();
        for (name, path) in self.mock_files(&directory)? {
            let (mock, _) = read_route(&path, &name)?;
            routes.push((name, mock));
        }
        routes.sort_by(|left, right| {
            left.0
                .to_lowercase()
                .cmp(&right.0.to_lowercase())
                .then_with(|| left.0.cmp(&right.0))
        });
        Ok(routes)
    }

    /// Load one mock with the hash of its raw bytes.
    pub fn load(&self, name: &str) -> FerroResult<LoadedMock> {
        let name = sanitize_mock_name(name)?;
        let Some(directory) = self.mock_directory(false)? else {
            return Err(not_found(&name));
        };
        let path = directory.join(mock_file_name(&name));
        load_route(&name, &path)
    }

    /// Create a default route and never overwrite an existing file.
    pub fn create(&self, name: &str) -> FerroResult<LoadedMock> {
        let name = sanitize_mock_name(name)?;
        let Some(directory) = self.mock_directory(true)? else {
            return Err(FerroError::new(
                ErrorCode::Io,
                "Failed to create the mocks folder",
            ));
        };
        let path = directory.join(mock_file_name(&name));
        let mock = MockRoute::default();
        let bytes = atomic::serialize_canonical(&mock)?;
        if bytes.len() as u64 > MAX_MOCK_FILE_BYTES {
            return Err(invalid("Mock file is larger than 1 MiB"));
        }
        match atomic::write_atomic(&path, &bytes, WriteMode::CreateNew) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                return Err(
                    FerroError::new(ErrorCode::Conflict, CREATE_CONFLICT_MESSAGE)
                        .with_path(display_path(&path)),
                );
            }
            Err(error) => {
                return Err(io_error(
                    "Failed to create the mock",
                    display_path(&path),
                    &error,
                ));
            }
        }
        load_route(&name, &path)
    }

    /// Save a mock with conflict detection.
    pub fn save(
        &self,
        name: &str,
        mock: &MockRoute,
        base_hash: &str,
        force: bool,
    ) -> FerroResult<LoadedMock> {
        let name = sanitize_mock_name(name)?;
        mock.validate()?;
        let Some(directory) = self.mock_directory(false)? else {
            return Err(not_found(&name));
        };
        let path = directory.join(mock_file_name(&name));
        let bytes = atomic::serialize_canonical(mock)?;
        if bytes.len() as u64 > MAX_MOCK_FILE_BYTES {
            return Err(invalid("Mock file is larger than 1 MiB"));
        }
        if !force {
            let (current, _) = read_route(&path, &name)?;
            let _ = current;
            let hash = atomic::hash_file(&path).map_err(|error| {
                io_error("Failed to hash the mock", display_path(&path), &error)
            })?;
            if hash != base_hash {
                return Err(FerroError::new(ErrorCode::Conflict, MOCK_CONFLICT_MESSAGE)
                    .with_path(display_path(&path)));
            }
        }
        atomic::write_atomic(&path, &bytes, WriteMode::Replace)
            .map_err(|error| io_error("Failed to save the mock", display_path(&path), &error))?;
        load_route(&name, &path)
    }

    /// Move a mock file to the OS Recycle Bin.
    pub fn delete(&self, name: &str) -> FerroResult<()> {
        let name = sanitize_mock_name(name)?;
        let Some(directory) = self.mock_directory(false)? else {
            return Err(not_found(&name));
        };
        let path = directory.join(mock_file_name(&name));
        ensure_regular_file(&path)?;
        trash::delete(&path).map_err(|error| {
            FerroError::new(ErrorCode::Io, "Failed to delete the mock")
                .with_detail(error.to_string())
                .with_path(display_path(&path))
        })
    }

    fn mock_directory(&self, create: bool) -> FerroResult<Option<PathBuf>> {
        let metadata_dir = self.root.join(METADATA_DIR);
        let Some(metadata_dir) =
            prepare_directory(&metadata_dir, create, "workspace metadata folder")?
        else {
            return Ok(None);
        };
        let directory = metadata_dir.join(MOCKS_DIR);
        let Some(directory) = prepare_directory(&directory, create, "mocks folder")? else {
            return Ok(None);
        };
        let canonical = fs::canonicalize(&directory).map_err(|error| {
            io_error(
                "Failed to resolve the mocks folder",
                display_path(&directory),
                &error,
            )
        })?;
        if !canonical.starts_with(&self.root) {
            return Err(
                path_not_allowed("The mocks folder is outside the workspace")
                    .with_path(display_path(&canonical)),
            );
        }
        Ok(Some(canonical))
    }

    fn mock_files(&self, directory: &Path) -> FerroResult<Vec<(String, PathBuf)>> {
        let entries = fs::read_dir(directory).map_err(|error| {
            io_error(
                "Failed to read the mocks folder",
                display_path(directory),
                &error,
            )
        })?;
        let mut files = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|error| {
                io_error(
                    "Failed to read the mocks folder",
                    display_path(directory),
                    &error,
                )
            })?;
            let file_type = entry.file_type().map_err(|error| {
                io_error(
                    "Failed to inspect a mock file",
                    display_path(&entry.path()),
                    &error,
                )
            })?;
            if !file_type.is_file() {
                continue;
            }
            let file_name = entry.file_name();
            let Some(file_name) = file_name.to_str() else {
                continue;
            };
            let Some(name) = mock_name_from_file_name(file_name) else {
                continue;
            };
            files.push((name, entry.path()));
        }
        Ok(files)
    }
}

fn load_route(name: &str, path: &Path) -> FerroResult<LoadedMock> {
    let metadata = ensure_regular_file(path)?;
    let modified_at = metadata
        .modified()
        .map(system_time_millis)
        .unwrap_or_else(|_| now_millis());
    let (mock, hash) = read_route(path, name)?;
    Ok(LoadedMock {
        name: name.to_owned(),
        hash,
        modified_at,
        mock,
    })
}

/// Read and parse a mock file, returning the route and its raw-byte hash.
fn read_route(path: &Path, name: &str) -> FerroResult<(MockRoute, String)> {
    let metadata = ensure_regular_file(path)?;
    if metadata.len() > MAX_MOCK_FILE_BYTES {
        return Err(invalid("Mock file is larger than 1 MiB").with_path(display_path(path)));
    }
    let bytes = fs::read(path)
        .map_err(|error| io_error("Failed to read the mock", display_path(path), &error))?;
    if bytes.len() as u64 > MAX_MOCK_FILE_BYTES {
        return Err(invalid("Mock file is larger than 1 MiB").with_path(display_path(path)));
    }
    if bytes.starts_with(&UTF8_BOM) {
        return Err(FerroError::new(
            ErrorCode::Parse,
            "Mock file must not start with a byte-order mark",
        )
        .with_path(display_path(path)));
    }
    let mock: MockRoute = serde_json::from_slice(&bytes).map_err(|error| {
        FerroError::new(ErrorCode::Parse, "Mock file is not valid JSON")
            .with_detail(format!("line {}, column {}", error.line(), error.column()))
            .with_path(display_path(path))
    })?;
    mock.validate().map_err(|error| {
        error
            .with_path(display_path(path))
            .with_detail(format!("Mock: {name}"))
    })?;
    Ok((mock, atomic::hash_bytes(&bytes)))
}

fn ensure_regular_file(path: &Path) -> FerroResult<fs::Metadata> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Err(FerroError::new(ErrorCode::NotFound, "Mock was not found")
                .with_path(display_path(path)));
        }
        Err(error) => {
            return Err(io_error(
                "Failed to inspect the mock",
                display_path(path),
                &error,
            ));
        }
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(
            path_not_allowed("Mock files must be regular files").with_path(display_path(path))
        );
    }
    Ok(metadata)
}

fn not_found(name: &str) -> FerroError {
    FerroError::new(ErrorCode::NotFound, "Mock was not found").with_detail(format!("Mock: {name}"))
}

fn invalid(message: &str) -> FerroError {
    FerroError::new(ErrorCode::InvalidInput, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace() -> tempfile::TempDir {
        tempfile::tempdir().expect("temp workspace")
    }

    #[test]
    fn create_writes_canonical_default_and_refuses_to_overwrite() {
        let dir = workspace();
        let store = MockStore::new(dir.path()).expect("store");
        let loaded = store.create("users").expect("create");
        assert_eq!(loaded.name, "users");
        assert_eq!(loaded.mock, MockRoute::default());
        let bytes = fs::read(store.directory().join("users.ferro-mock.json")).expect("read");
        assert!(bytes.ends_with(b"\n"));
        assert!(!bytes.windows(2).any(|pair| pair == b"\r\n"));
        assert!(bytes.starts_with(b"{\n  \"version\": 1,"));

        let error = store.create("users").expect_err("second create");
        assert_eq!(error.code, ErrorCode::Conflict);
    }

    #[test]
    fn save_detects_conflicts_and_force_overwrites() {
        let dir = workspace();
        let store = MockStore::new(dir.path()).expect("store");
        let loaded = store.create("users").expect("create");
        let mut mock = loaded.mock.clone();
        mock.status = 201;
        let saved = store
            .save("users", &mock, &loaded.hash, false)
            .expect("save");
        assert_eq!(saved.mock.status, 201);

        let error = store
            .save("users", &mock, &loaded.hash, false)
            .expect_err("stale save");
        assert_eq!(error.code, ErrorCode::Conflict);
        assert_eq!(error.message, MOCK_CONFLICT_MESSAGE);
        let forced = store
            .save("users", &mock, &loaded.hash, true)
            .expect("forced save");
        assert_eq!(forced.mock.status, 201);
    }

    #[test]
    fn invalid_routes_are_rejected_before_writing() {
        let dir = workspace();
        let store = MockStore::new(dir.path()).expect("store");
        let loaded = store.create("users").expect("create");
        let mut mock = loaded.mock.clone();
        mock.path = "users".to_owned();
        let error = store
            .save("users", &mock, &loaded.hash, true)
            .expect_err("invalid route");
        assert_eq!(error.code, ErrorCode::InvalidInput);
    }

    #[test]
    fn parse_errors_never_quote_file_content() {
        let dir = workspace();
        let store = MockStore::new(dir.path()).expect("store");
        store.create("users").expect("create");
        fs::write(
            store.directory().join("users.ferro-mock.json"),
            r#"{"version": 1, "status": "top-secret"}"#,
        )
        .expect("write");
        let error = store.load("users").expect_err("parse error");
        assert_eq!(error.code, ErrorCode::Parse);
        let detail = error.detail.unwrap_or_default();
        assert!(detail.starts_with("line "));
        assert!(!detail.contains("top-secret"));
    }

    #[test]
    fn names_strip_one_mock_suffix_and_reject_secrets() {
        let dir = workspace();
        let store = MockStore::new(dir.path()).expect("store");
        let loaded = store.create("users.ferro-mock").expect("create");
        assert_eq!(loaded.name, "users");
        assert_eq!(
            store.canonical_name("users.ferro-mock.json").expect("name"),
            "users"
        );
        assert!(store.create("tokens.secrets").is_err());
        assert!(store.create("CON").is_err());
    }

    #[test]
    fn list_ignores_unrelated_files_and_sorts() {
        let dir = workspace();
        let store = MockStore::new(dir.path()).expect("store");
        store.create("beta").expect("beta");
        store.create("Alpha").expect("alpha");
        fs::write(store.directory().join("notes.txt"), "ignored").expect("write");
        let names: Vec<String> = store
            .list()
            .expect("list")
            .into_iter()
            .map(|summary| summary.name)
            .collect();
        assert_eq!(names, vec!["Alpha".to_owned(), "beta".to_owned()]);
    }
}
