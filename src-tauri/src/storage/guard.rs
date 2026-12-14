//! The single path guard for every workspace-relative file operation.

use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::storage::naming::is_reserved_device_name;
use crate::storage::{display_path, io_error, path_not_allowed};

/// Validated, canonical workspace root.
///
/// Relative paths are validated for forbidden syntax first, then resolved against
/// the root and canonicalized. The canonical result must stay inside the root, so
/// `..` segments and symlinks that leave the workspace are rejected.
#[derive(Debug, Clone)]
pub struct WorkspaceGuard {
    root: PathBuf,
}

impl WorkspaceGuard {
    /// Canonicalize an absolute workspace folder.
    pub fn new(root: impl AsRef<Path>) -> FerroResult<Self> {
        let root = root.as_ref();
        if root.as_os_str().is_empty() {
            return Err(path_not_allowed("Workspace path is empty"));
        }
        if !root.is_absolute() {
            return Err(path_not_allowed("Workspace path must be absolute"));
        }
        let canonical = fs::canonicalize(root).map_err(|error| match error.kind() {
            ErrorKind::NotFound => path_not_allowed("Workspace folder does not exist"),
            _ => io_error(
                "Failed to open the workspace folder",
                display_path(root),
                &error,
            ),
        })?;
        let metadata = fs::metadata(&canonical).map_err(|error| {
            io_error(
                "Failed to inspect the workspace folder",
                display_path(&canonical),
                &error,
            )
        })?;
        if !metadata.is_dir() {
            return Err(path_not_allowed("Workspace path is not a directory"));
        }
        Ok(Self { root: canonical })
    }

    /// Canonical workspace root.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Root formatted for display in the UI and app-local state.
    pub fn display_root(&self) -> String {
        display_path(&self.root)
    }

    /// Resolve a relative path to an existing workspace entry.
    pub fn resolve_existing(&self, relative: &str) -> FerroResult<PathBuf> {
        let candidate = self.join_relative(relative)?;
        self.ensure_no_symlink_components(relative)?;
        let canonical = match fs::canonicalize(&candidate) {
            Ok(path) => path,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Err(
                    FerroError::new(ErrorCode::NotFound, "Workspace entry was not found")
                        .with_path(relative.to_owned()),
                );
            }
            Err(error) => {
                return Err(io_error(
                    "Failed to resolve a workspace entry",
                    relative,
                    &error,
                ));
            }
        };
        self.ensure_inside(&canonical, relative)?;
        Ok(canonical)
    }

    /// Resolve a relative path that does not have to exist yet.
    ///
    /// For a new entry the parent must exist; its canonical form must stay inside
    /// the workspace. An existing entry is resolved like [`Self::resolve_existing`].
    pub fn resolve_new(&self, relative: &str) -> FerroResult<PathBuf> {
        let candidate = self.join_relative(relative)?;
        self.ensure_no_symlink_components(relative)?;
        match fs::symlink_metadata(&candidate) {
            Ok(_) => {
                let canonical = fs::canonicalize(&candidate).map_err(|error| {
                    io_error("Failed to resolve a workspace entry", relative, &error)
                })?;
                self.ensure_inside(&canonical, relative)?;
                Ok(canonical)
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                let parent = candidate
                    .parent()
                    .ok_or_else(|| path_not_allowed("Workspace path has no parent directory"))?;
                let canonical_parent = match fs::canonicalize(parent) {
                    Ok(path) => path,
                    Err(error) if error.kind() == ErrorKind::NotFound => {
                        return Err(FerroError::new(
                            ErrorCode::NotFound,
                            "Workspace folder was not found",
                        )
                        .with_path(relative.to_owned()));
                    }
                    Err(error) => {
                        return Err(io_error(
                            "Failed to resolve the parent folder",
                            relative,
                            &error,
                        ));
                    }
                };
                self.ensure_inside(&canonical_parent, relative)?;
                let metadata = fs::metadata(&canonical_parent).map_err(|error| {
                    io_error("Failed to inspect the parent folder", relative, &error)
                })?;
                if !metadata.is_dir() {
                    return Err(path_not_allowed("Parent path is not a directory")
                        .with_path(relative.to_owned()));
                }
                let name = candidate
                    .file_name()
                    .ok_or_else(|| path_not_allowed("Workspace path has no file name"))?;
                Ok(canonical_parent.join(name))
            }
            Err(error) => Err(io_error(
                "Failed to inspect a workspace entry",
                relative,
                &error,
            )),
        }
    }

    /// Workspace-relative `/`-separated form of an already canonical path.
    pub fn relative_from(&self, path: &Path) -> FerroResult<String> {
        let relative = path
            .strip_prefix(&self.root)
            .map_err(|_| path_not_allowed("Path is outside the workspace"))?;
        let mut segments = Vec::new();
        for component in relative.components() {
            match component {
                Component::Normal(value) => {
                    let text = value
                        .to_str()
                        .ok_or_else(|| path_not_allowed("Path is not valid UTF-8"))?;
                    segments.push(text);
                }
                _ => return Err(path_not_allowed("Path is outside the workspace")),
            }
        }
        Ok(segments.join("/"))
    }

    fn join_relative(&self, relative: &str) -> FerroResult<PathBuf> {
        let segments = validate_relative(relative)?;
        let mut path = self.root.clone();
        path.extend(segments);
        Ok(path)
    }

    fn ensure_no_symlink_components(&self, relative: &str) -> FerroResult<()> {
        let segments = validate_relative(relative)?;
        let mut current = self.root.clone();
        for segment in segments {
            current.push(segment);
            match fs::symlink_metadata(&current) {
                Ok(metadata) if metadata.file_type().is_symlink() => {
                    return Err(
                        path_not_allowed("Workspace path must not use symbolic links")
                            .with_path(relative.to_owned()),
                    );
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
        Ok(())
    }

    fn ensure_inside(&self, canonical: &Path, relative: &str) -> FerroResult<()> {
        if canonical.starts_with(&self.root) {
            Ok(())
        } else {
            Err(path_not_allowed("Path escapes the workspace via a symlink")
                .with_path(relative.to_owned()))
        }
    }
}

fn validate_relative(relative: &str) -> FerroResult<Vec<&str>> {
    if relative.is_empty() {
        return Err(path_not_allowed("Workspace path is empty"));
    }
    if relative.contains('\0') {
        return Err(path_not_allowed("Workspace path contains a NUL byte"));
    }
    if relative.chars().any(char::is_control) {
        return Err(path_not_allowed(
            "Workspace path contains a control character",
        ));
    }
    if relative.starts_with('/') || relative.starts_with('\\') {
        return Err(path_not_allowed("Workspace path must be relative"));
    }
    if relative
        .chars()
        .any(|value| matches!(value, '<' | '>' | ':' | '"' | '|' | '?' | '*' | '\\'))
    {
        return Err(path_not_allowed(
            "Workspace path contains a forbidden character",
        ));
    }
    let bytes = relative.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(path_not_allowed(
            "Workspace path must not contain a drive prefix",
        ));
    }
    let segments: Vec<&str> = relative.split('/').collect();
    if segments.iter().any(|segment| segment.is_empty()) {
        return Err(path_not_allowed("Workspace path contains an empty segment"));
    }
    for segment in &segments {
        if *segment == "." || *segment == ".." {
            return Err(path_not_allowed(
                "Workspace path must not contain relative segments",
            ));
        }
        if segment.starts_with('.') {
            return Err(path_not_allowed(
                "Workspace path must not touch hidden entries",
            ));
        }
        if segment.ends_with(' ') || segment.ends_with('.') {
            return Err(path_not_allowed(
                "Workspace path segment ends with a space or a dot",
            ));
        }
        if is_reserved_device_name(segment) {
            return Err(path_not_allowed(
                "Workspace path contains a reserved device name",
            ));
        }
    }
    Ok(segments)
}

#[cfg(test)]
mod tests {
    use crate::error::ErrorCode;

    use super::WorkspaceGuard;

    fn guard() -> (tempfile::TempDir, WorkspaceGuard) {
        let directory = tempfile::tempdir().expect("tempdir");
        let guard = WorkspaceGuard::new(directory.path()).expect("guard");
        (directory, guard)
    }

    fn assert_rejected(guard: &WorkspaceGuard, path: &str) {
        let error = guard
            .resolve_existing(path)
            .expect_err("path must be rejected");
        assert_eq!(error.code, ErrorCode::PathNotAllowed, "path: {path}");
    }

    #[test]
    fn accepts_normal_nested_paths() {
        let (directory, guard) = guard();
        std::fs::create_dir_all(directory.path().join("a/b")).expect("mkdir");
        std::fs::write(directory.path().join("a/b/users.ferro.json"), b"{}").expect("write");
        let resolved = guard
            .resolve_existing("a/b/users.ferro.json")
            .expect("resolve");
        assert!(resolved.is_file());
        let new_path = guard
            .resolve_new("a/b/new.ferro.json")
            .expect("resolve new");
        assert_eq!(
            new_path.file_name().and_then(|name| name.to_str()),
            Some("new.ferro.json")
        );
    }

    #[test]
    fn rejects_forbidden_path_syntax() {
        let (_directory, guard) = guard();
        for path in [
            "",
            ".",
            "..",
            "a/../b",
            "a/./b",
            "/absolute.ferro.json",
            "C:/drive.ferro.json",
            "C:\\drive.ferro.json",
            "C:drive.ferro.json",
            "\\\\server\\share",
            "nul\0byte",
            "control\u{7}char",
            "a<b",
            "a>b",
            "a:b",
            "a\"b",
            "a|b",
            "a?b",
            "a*b",
            "back\\slash",
            "trailing ",
            "trailing.",
            "folder/name ",
            "folder/name.",
            "CON",
            "con.ferro.json",
            "folder/LPT1",
            ".ferroapi/workspace.json",
            ".git/config",
            "folder/.hidden/request.ferro.json",
            "a//b",
            "a/",
        ] {
            assert_rejected(&guard, path);
        }
    }

    #[test]
    fn resolves_the_canonical_root() {
        let (directory, guard) = guard();
        let expected = std::fs::canonicalize(directory.path()).expect("canonicalize");
        assert_eq!(guard.root(), expected);
        assert!(std::path::Path::new(&guard.display_root()).is_absolute());
    }

    #[cfg(windows)]
    #[test]
    fn rejects_symlinks_that_escape_the_workspace() {
        let (directory, guard) = guard();
        let outside = tempfile::tempdir().expect("outside");
        let secret = outside.path().join("secret.ferro.json");
        std::fs::write(&secret, b"{}").expect("write");
        let link = directory.path().join("link.ferro.json");
        if std::os::windows::fs::symlink_file(&secret, &link).is_err() {
            // Creating symlinks can require developer mode; only this case is skipped.
            return;
        }
        assert_rejected(&guard, "link.ferro.json");
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinks_that_escape_the_workspace() {
        let (directory, guard) = guard();
        let outside = tempfile::tempdir().expect("outside");
        let secret = outside.path().join("secret.ferro.json");
        std::fs::write(&secret, b"{}").expect("write");
        let link = directory.path().join("link.ferro.json");
        std::os::unix::fs::symlink(&secret, &link).expect("symlink");
        assert_rejected(&guard, "link.ferro.json");
    }

    #[test]
    fn rejects_a_root_that_is_not_a_directory() {
        let directory = tempfile::tempdir().expect("tempdir");
        let file = directory.path().join("file.txt");
        std::fs::write(&file, b"x").expect("write");
        let error = WorkspaceGuard::new(&file).expect_err("file root must be rejected");
        assert_eq!(error.code, ErrorCode::PathNotAllowed);
    }

    #[test]
    fn relative_from_uses_forward_slashes() {
        let (directory, guard) = guard();
        std::fs::create_dir_all(directory.path().join("a/b")).expect("mkdir");
        let canonical = std::fs::canonicalize(directory.path().join("a/b")).expect("canonicalize");
        assert_eq!(guard.relative_from(&canonical).expect("relative"), "a/b");
    }
}
