//! Rename, move and duplicate operations for workspace entries.

use std::ffi::OsStr;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::workspace::{EntryChange, NodeKind};
use crate::storage::MAX_REQUEST_BYTES;
use crate::storage::atomic::{self, WriteMode};
use crate::storage::guard::WorkspaceGuard;
use crate::storage::naming::{
    REQUEST_SUFFIX, is_request_file_name, request_display_name, sanitize_display_name,
};
use crate::storage::watcher::EchoSuppression;
use crate::storage::{MAX_SCAN_DEPTH, io_error, path_not_allowed};

const MAX_DUPLICATED_FILES: u32 = 5000;

fn entry_kind(path: &Path) -> FerroResult<NodeKind> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|error| io_error("Failed to inspect the workspace entry", "", &error))?;
    if metadata.file_type().is_symlink() {
        return Err(path_not_allowed(
            "Workspace entries must not be symbolic links",
        ));
    }
    if metadata.is_dir() {
        Ok(NodeKind::Folder)
    } else if metadata.is_file() {
        Ok(NodeKind::Request)
    } else {
        Err(path_not_allowed(
            "Only files and folders can be changed here",
        ))
    }
}

fn parent_of(relative: &str) -> &str {
    relative.rsplit_once('/').map_or("", |(parent, _)| parent)
}

fn child_relative(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_owned()
    } else {
        format!("{parent}/{name}")
    }
}

fn file_name_of(path: &Path) -> FerroResult<String> {
    path.file_name()
        .and_then(OsStr::to_str)
        .map(str::to_owned)
        .ok_or_else(|| path_not_allowed("Workspace entry name is not valid UTF-8"))
}

/// Resolve a name collision case-insensitively, matching Windows behaviour.
fn find_collision(parent: &Path, name: &str) -> FerroResult<Option<String>> {
    let entries = match fs::read_dir(parent) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(io_error(
                "Failed to inspect the target folder",
                parent.to_string_lossy(),
                &error,
            ));
        }
    };
    let needle = name.to_lowercase();
    for entry in entries {
        let entry = entry.map_err(|error| {
            io_error(
                "Failed to inspect the target folder",
                parent.to_string_lossy(),
                &error,
            )
        })?;
        let candidate = entry.file_name();
        let Some(candidate) = candidate.to_str() else {
            continue;
        };
        if candidate.to_lowercase() == needle {
            return Ok(Some(candidate.to_owned()));
        }
    }
    Ok(None)
}

fn requested_name(input: Option<&str>, fallback: &str) -> FerroResult<String> {
    match input {
        Some(name) => sanitize_display_name(name),
        None => sanitize_display_name(fallback),
    }
}

/// Rename a request or folder in place.
pub fn rename(
    guard: &WorkspaceGuard,
    suppression: &EchoSuppression,
    relative: &str,
    new_name: &str,
) -> FerroResult<EntryChange> {
    let source = guard.resolve_existing(relative)?;
    let kind = entry_kind(&source)?;
    let parent = parent_of(relative);
    let parent_path = if parent.is_empty() {
        guard.root().to_path_buf()
    } else {
        let path = guard.resolve_existing(parent)?;
        if !path.is_dir() {
            return Err(path_not_allowed("The parent path is not a folder"));
        }
        path
    };

    let display = sanitize_display_name(new_name)?;
    let current_name = file_name_of(&source)?;
    let target_file_name = match kind {
        NodeKind::Request => {
            if !is_request_file_name(&current_name) {
                return Err(path_not_allowed(
                    "Only files ending in .ferro.json can be renamed as requests",
                ));
            }
            format!("{display}{REQUEST_SUFFIX}")
        }
        NodeKind::Folder => display.clone(),
    };
    let target_relative = child_relative(parent, &target_file_name);
    let target = parent_path.join(&target_file_name);

    if target_relative == relative && target_file_name == current_name {
        return Ok(EntryChange {
            from: relative.to_owned(),
            to: relative.to_owned(),
            name: display,
            kind,
            skipped_files: 0,
        });
    }
    if let Some(collision) = find_collision(&parent_path, &target_file_name)?
        && collision != current_name
    {
        return Err(FerroError::new(
            ErrorCode::Conflict,
            "An entry with this name already exists",
        )
        .with_path(target_relative));
    }

    suppression.record_rename(relative, &target_relative);
    fs::rename(&source, &target)
        .map_err(|error| io_error("Failed to rename the workspace entry", relative, &error))?;
    Ok(EntryChange {
        from: relative.to_owned(),
        to: target_relative,
        name: display,
        kind,
        skipped_files: 0,
    })
}

/// Move a request or folder into another folder.
pub fn move_entry(
    guard: &WorkspaceGuard,
    suppression: &EchoSuppression,
    relative: &str,
    destination: &str,
) -> FerroResult<EntryChange> {
    let source = guard.resolve_existing(relative)?;
    let kind = entry_kind(&source)?;
    let parent = parent_of(relative);
    let file_name = file_name_of(&source)?;
    let display = match kind {
        NodeKind::Request => request_display_name(&file_name),
        NodeKind::Folder => file_name.clone(),
    };

    if destination == parent {
        return Ok(EntryChange {
            from: relative.to_owned(),
            to: relative.to_owned(),
            name: display,
            kind,
            skipped_files: 0,
        });
    }

    let destination_path = if destination.is_empty() {
        guard.root().to_path_buf()
    } else {
        let path = guard.resolve_existing(destination)?;
        if !path.is_dir() {
            return Err(path_not_allowed("The destination is not a folder"));
        }
        path
    };
    if kind == NodeKind::Folder && destination_path.starts_with(&source) {
        return Err(path_not_allowed("A folder cannot be moved inside itself"));
    }

    let target_relative = child_relative(destination, &file_name);
    let target = destination_path.join(&file_name);
    if find_collision(&destination_path, &file_name)?.is_some() {
        return Err(FerroError::new(
            ErrorCode::Conflict,
            "An entry with this name already exists in the destination",
        )
        .with_path(target_relative));
    }

    suppression.record_rename(relative, &target_relative);
    fs::rename(&source, &target)
        .map_err(|error| io_error("Failed to move the workspace entry", relative, &error))?;
    Ok(EntryChange {
        from: relative.to_owned(),
        to: target_relative,
        name: display,
        kind,
        skipped_files: 0,
    })
}

/// Duplicate a request or folder. Folders copy request files and subfolders only.
pub fn duplicate(
    guard: &WorkspaceGuard,
    suppression: &EchoSuppression,
    relative: &str,
    name: Option<&str>,
) -> FerroResult<EntryChange> {
    let source = guard.resolve_existing(relative)?;
    let kind = entry_kind(&source)?;
    let parent = parent_of(relative);
    let parent_path = if parent.is_empty() {
        guard.root().to_path_buf()
    } else {
        let path = guard.resolve_existing(parent)?;
        if !path.is_dir() {
            return Err(path_not_allowed("The parent path is not a folder"));
        }
        path
    };
    let current_name = file_name_of(&source)?;

    let base = match kind {
        NodeKind::Request => request_display_name(&current_name),
        NodeKind::Folder => current_name.clone(),
    };
    let requested = requested_name(name, &format!("{base} copy"))?;
    let (target_name, target_file_name) = match kind {
        NodeKind::Request => {
            let requested = match name {
                Some(_) => requested,
                None => next_available_name(&parent_path, &requested, kind)?,
            };
            let file_name = format!("{requested}{REQUEST_SUFFIX}");
            (requested, file_name)
        }
        NodeKind::Folder => {
            let requested = match name {
                Some(_) => requested,
                None => next_available_name(&parent_path, &requested, kind)?,
            };
            (requested.clone(), requested)
        }
    };
    let target = parent_path.join(&target_file_name);
    let target_relative = child_relative(parent, &target_file_name);
    if find_collision(&parent_path, &target_file_name)?.is_some() {
        return Err(FerroError::new(
            ErrorCode::Conflict,
            "An entry with this name already exists",
        )
        .with_path(target_relative));
    }

    let skipped = match kind {
        NodeKind::Request => {
            copy_request_file(&source, &target, &target_relative, suppression)?;
            0
        }
        NodeKind::Folder => {
            fs::create_dir(&target).map_err(|error| {
                io_error(
                    "Failed to create the copied folder",
                    &target_relative,
                    &error,
                )
            })?;
            let mut copied = 0_u32;
            copy_folder(guard, suppression, &source, &target, 0, &mut copied)?
        }
    };

    Ok(EntryChange {
        from: relative.to_owned(),
        to: target_relative,
        name: target_name,
        kind,
        skipped_files: skipped,
    })
}

fn next_available_name(parent: &Path, base: &str, kind: NodeKind) -> FerroResult<String> {
    let base = base.trim();
    for index in 1..=9999_u32 {
        let candidate = if index == 1 {
            base.to_owned()
        } else {
            format!("{base} {index}")
        };
        let file_name = match kind {
            NodeKind::Request => format!("{candidate}{REQUEST_SUFFIX}"),
            NodeKind::Folder => candidate.clone(),
        };
        if find_collision(parent, &file_name)?.is_none() {
            return Ok(candidate);
        }
    }
    Err(FerroError::new(
        ErrorCode::Conflict,
        "Could not find an available name for the copy",
    ))
}

fn copy_request_file(
    source: &Path,
    target: &Path,
    target_relative: &str,
    suppression: &EchoSuppression,
) -> FerroResult<()> {
    let metadata = fs::metadata(source).map_err(|error| {
        io_error(
            "Failed to inspect the request file",
            target_relative,
            &error,
        )
    })?;
    if metadata.len() > MAX_REQUEST_BYTES {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "Request files must be 4 MiB or smaller",
        )
        .with_path(target_relative.to_owned()));
    }
    let bytes = fs::read(source)
        .map_err(|error| io_error("Failed to read the request file", target_relative, &error))?;
    let hash = atomic::hash_bytes(&bytes);
    suppression.record_write(target_relative, &hash);
    atomic::write_atomic(target, &bytes, WriteMode::CreateNew)
        .map_err(|error| io_error("Failed to copy the request file", target_relative, &error))
}

fn copy_folder(
    guard: &WorkspaceGuard,
    suppression: &EchoSuppression,
    source: &Path,
    destination: &Path,
    depth: usize,
    copied: &mut u32,
) -> FerroResult<u32> {
    if depth >= MAX_SCAN_DEPTH {
        return Ok(0);
    }
    let entries = fs::read_dir(source).map_err(|error| {
        io_error(
            "Failed to read the folder being copied",
            source.to_string_lossy(),
            &error,
        )
    })?;
    let mut skipped = 0_u32;
    for entry in entries {
        let entry = entry.map_err(|error| {
            io_error(
                "Failed to read the folder being copied",
                source.to_string_lossy(),
                &error,
            )
        })?;
        let file_type = entry.file_type().map_err(|error| {
            io_error(
                "Failed to inspect the folder being copied",
                entry.path().to_string_lossy(),
                &error,
            )
        })?;
        if file_type.is_symlink() {
            skipped += 1;
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            skipped += 1;
            continue;
        };
        if name.starts_with('.') {
            skipped += 1;
            continue;
        }
        let target = destination.join(name);
        if file_type.is_dir() {
            fs::create_dir(&target).map_err(|error| {
                io_error(
                    "Failed to create the copied folder",
                    target.to_string_lossy(),
                    &error,
                )
            })?;
            skipped += copy_folder(
                guard,
                suppression,
                &entry.path(),
                &target,
                depth + 1,
                copied,
            )?;
        } else if file_type.is_file() && is_request_file_name(name) {
            if *copied >= MAX_DUPLICATED_FILES {
                return Err(FerroError::new(
                    ErrorCode::InvalidInput,
                    "The folder contains too many request files to duplicate",
                ));
            }
            let relative = guard.relative_from(&target)?;
            copy_request_file(&entry.path(), &target, &relative, suppression)?;
            *copied += 1;
        } else {
            skipped += 1;
        }
    }
    Ok(skipped)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use crate::models::workspace::NodeKind;
    use crate::storage::ECHO_WINDOW;
    use crate::storage::guard::WorkspaceGuard;
    use crate::storage::watcher::EchoSuppression;

    use super::{duplicate, move_entry, rename};

    fn workspace() -> (tempfile::TempDir, WorkspaceGuard, EchoSuppression) {
        let directory = tempfile::tempdir().expect("tempdir");
        let guard = WorkspaceGuard::new(directory.path()).expect("guard");
        let suppression = EchoSuppression::new(directory.path(), ECHO_WINDOW);
        (directory, guard, suppression)
    }

    #[test]
    fn renames_a_request_and_keeps_the_suffix() {
        let (directory, guard, suppression) = workspace();
        fs::write(directory.path().join("users.ferro.json"), b"{}").expect("write");
        let change = rename(&guard, &suppression, "users.ferro.json", "People").expect("rename");
        assert_eq!(change.to, "People.ferro.json");
        assert_eq!(change.kind, NodeKind::Request);
        assert!(directory.path().join("People.ferro.json").is_file());
    }

    #[test]
    fn renaming_to_an_existing_name_is_a_conflict() {
        let (directory, guard, suppression) = workspace();
        fs::write(directory.path().join("a.ferro.json"), b"{}").expect("write");
        fs::write(directory.path().join("b.ferro.json"), b"{}").expect("write");
        let error = rename(&guard, &suppression, "a.ferro.json", "b").expect_err("conflict");
        assert_eq!(error.code, crate::error::ErrorCode::Conflict);
    }

    #[test]
    fn moves_a_request_into_a_folder() {
        let (directory, guard, suppression) = workspace();
        fs::create_dir(directory.path().join("folder")).expect("mkdir");
        fs::write(directory.path().join("users.ferro.json"), b"{}").expect("write");
        let change = move_entry(&guard, &suppression, "users.ferro.json", "folder").expect("move");
        assert_eq!(change.to, "folder/users.ferro.json");
        assert!(directory.path().join("folder/users.ferro.json").is_file());
    }

    #[test]
    fn rejects_moving_a_folder_inside_itself() {
        let (directory, guard, suppression) = workspace();
        fs::create_dir_all(directory.path().join("a/b")).expect("mkdir");
        let error = move_entry(&guard, &suppression, "a", "a/b").expect_err("rejected");
        assert_eq!(error.code, crate::error::ErrorCode::PathNotAllowed);
    }

    #[test]
    fn duplicates_a_folder_and_skips_other_files() {
        let (directory, guard, suppression) = workspace();
        fs::create_dir_all(directory.path().join("api/nested")).expect("mkdir");
        fs::write(directory.path().join("api/a.ferro.json"), b"{\"a\":1}").expect("write");
        fs::write(directory.path().join("api/notes.txt"), b"notes").expect("write");
        fs::write(
            directory.path().join("api/nested/b.ferro.json"),
            b"{\"b\":2}",
        )
        .expect("write");

        let change = duplicate(&guard, &suppression, "api", None).expect("duplicate");
        assert_eq!(change.to, "api copy");
        assert_eq!(change.skipped_files, 1);
        assert!(directory.path().join("api copy/a.ferro.json").is_file());
        assert!(
            directory
                .path()
                .join("api copy/nested/b.ferro.json")
                .is_file()
        );
        assert!(!directory.path().join("api copy/notes.txt").exists());
    }

    #[test]
    fn duplicate_names_increment_when_taken() {
        let (directory, guard, suppression) = workspace();
        fs::write(directory.path().join("users.ferro.json"), b"{}").expect("write");
        let first = duplicate(&guard, &suppression, "users.ferro.json", None).expect("first");
        let second = duplicate(&guard, &suppression, "users.ferro.json", None).expect("second");
        assert_eq!(first.to, "users copy.ferro.json");
        assert_eq!(second.to, "users copy 2.ferro.json");
    }
}
