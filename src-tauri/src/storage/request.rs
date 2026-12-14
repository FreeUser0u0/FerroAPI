//! Request-file operations: load, save, create, delete.

use std::ffi::OsStr;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::request::RequestFile;
use crate::models::workspace::{CreatedFolder, LoadedRequest, SavedRequest};

use super::atomic::{self, WriteMode};
use super::guard::WorkspaceGuard;
use super::naming::{
    REQUEST_SUFFIX, is_request_file_name, request_display_name, sanitize_display_name,
};
use super::watcher::EchoSuppression;
use super::{
    MAX_REQUEST_BYTES, UTF8_BOM, io_error, now_millis, path_not_allowed, system_time_millis,
};

/// Message used when a save is based on stale file contents.
pub const CONFLICT_MESSAGE: &str = "File changed on disk since it was loaded";

/// Load a request file and hash its raw bytes.
pub fn load(guard: &WorkspaceGuard, relative: &str) -> FerroResult<LoadedRequest> {
    let (path, file_name) = resolve_request_file(guard, relative)?;
    let metadata = fs::metadata(&path)
        .map_err(|error| io_error("Failed to inspect the request file", relative, &error))?;
    if metadata.len() > MAX_REQUEST_BYTES {
        return Err(request_too_large(relative));
    }
    let bytes = fs::read(&path)
        .map_err(|error| io_error("Failed to read the request file", relative, &error))?;
    if bytes.starts_with(&UTF8_BOM) {
        return Err(parse_error(
            relative,
            "Request files must be UTF-8 without a byte-order mark",
            None,
        ));
    }
    let request: RequestFile = serde_json::from_slice(&bytes).map_err(|error| {
        parse_error(
            relative,
            "Request file is not valid JSON",
            Some(error.to_string()),
        )
    })?;
    Ok(LoadedRequest {
        path: relative.to_owned(),
        name: request_display_name(&file_name),
        hash: atomic::hash_bytes(&bytes),
        modified_at: modified_millis(&metadata),
        request,
    })
}

/// Save an existing request file with conflict detection and an atomic replace.
pub fn save(
    guard: &WorkspaceGuard,
    suppression: &EchoSuppression,
    relative: &str,
    request: &RequestFile,
    base_hash: &str,
    force: bool,
) -> FerroResult<SavedRequest> {
    let (path, file_name) = resolve_request_file(guard, relative)?;
    let current_hash = atomic::hash_file(&path)
        .map_err(|error| io_error("Failed to read the request file", relative, &error))?;
    if !force && current_hash != base_hash {
        return Err(
            FerroError::new(ErrorCode::Conflict, CONFLICT_MESSAGE).with_path(relative.to_owned())
        );
    }
    let bytes = atomic::serialize_canonical(request)?;
    if bytes.len() as u64 > MAX_REQUEST_BYTES {
        return Err(request_too_large(relative));
    }
    let hash = atomic::hash_bytes(&bytes);
    suppression.record_write(relative, &hash);
    atomic::write_atomic(&path, &bytes, WriteMode::Replace)
        .map_err(|error| io_error("Failed to save the request file", relative, &error))?;
    let modified_at =
        fs::metadata(&path).map_or_else(|_| now_millis(), |metadata| modified_millis(&metadata));
    Ok(SavedRequest {
        path: relative.to_owned(),
        name: request_display_name(&file_name),
        hash,
        modified_at,
        created: false,
    })
}

/// Create a new request file inside an existing folder, never overwriting.
pub fn create_request(
    guard: &WorkspaceGuard,
    suppression: &EchoSuppression,
    folder: &str,
    name: &str,
    request: &RequestFile,
) -> FerroResult<SavedRequest> {
    let parent = resolve_parent_folder(guard, folder)?;
    let name = sanitize_display_name(name)?;
    let file_name = format!("{name}{REQUEST_SUFFIX}");
    let relative = child_relative(guard, &parent, &file_name)?;
    let path = parent.join(&file_name);
    ensure_absent(&path, &relative, "A request with this name already exists")?;
    let bytes = atomic::serialize_canonical(request)?;
    if bytes.len() as u64 > MAX_REQUEST_BYTES {
        return Err(request_too_large(&relative));
    }
    let hash = atomic::hash_bytes(&bytes);
    suppression.record_write(&relative, &hash);
    atomic::write_atomic(&path, &bytes, WriteMode::CreateNew).map_err(|error| {
        match error.kind() {
            ErrorKind::AlreadyExists => FerroError::new(
                ErrorCode::Conflict,
                "A request with this name already exists",
            )
            .with_path(relative.clone()),
            ErrorKind::NotFound => {
                FerroError::new(ErrorCode::NotFound, "Workspace folder was not found")
                    .with_path(folder.to_owned())
            }
            _ => io_error(
                "Failed to create the request file",
                relative.as_str(),
                &error,
            ),
        }
    })?;
    let modified_at =
        fs::metadata(&path).map_or_else(|_| now_millis(), |metadata| modified_millis(&metadata));
    Ok(SavedRequest {
        path: relative,
        name,
        hash,
        modified_at,
        created: true,
    })
}

/// Create a folder inside an existing parent, never overwriting.
pub fn create_folder(
    guard: &WorkspaceGuard,
    parent: &str,
    name: &str,
) -> FerroResult<CreatedFolder> {
    let parent_path = resolve_parent_folder(guard, parent)?;
    let name = sanitize_display_name(name)?;
    let relative = child_relative(guard, &parent_path, &name)?;
    let path = parent_path.join(&name);
    ensure_absent(&path, &relative, "A folder with this name already exists")?;
    fs::create_dir(&path).map_err(|error| match error.kind() {
        ErrorKind::AlreadyExists => FerroError::new(
            ErrorCode::Conflict,
            "A folder with this name already exists",
        )
        .with_path(relative.clone()),
        ErrorKind::NotFound => {
            FerroError::new(ErrorCode::NotFound, "Workspace folder was not found")
                .with_path(parent.to_owned())
        }
        _ => io_error("Failed to create the folder", relative.as_str(), &error),
    })?;
    Ok(CreatedFolder {
        path: relative,
        name,
    })
}

/// Move a file or folder to the OS Recycle Bin.
///
/// The root itself and hidden entries (including `.ferroapi/`) are rejected by
/// the path guard before reaching this function.
pub fn delete(
    guard: &WorkspaceGuard,
    suppression: &EchoSuppression,
    relative: &str,
) -> FerroResult<()> {
    let path = guard.resolve_existing(relative)?;
    let metadata = fs::symlink_metadata(&path)
        .map_err(|error| io_error("Failed to inspect the workspace entry", relative, &error))?;
    if !metadata.is_file() && !metadata.is_dir() {
        return Err(path_not_allowed("Only files and folders can be deleted")
            .with_path(relative.to_owned()));
    }
    suppression.record_delete(relative);
    trash::delete(&path).map_err(|error| {
        FerroError::new(
            ErrorCode::Io,
            "Failed to move the workspace entry to the trash",
        )
        .with_detail(error.to_string())
        .with_path(relative.to_owned())
    })?;
    Ok(())
}

fn resolve_request_file(guard: &WorkspaceGuard, relative: &str) -> FerroResult<(PathBuf, String)> {
    let path = guard.resolve_existing(relative)?;
    let metadata = fs::metadata(&path)
        .map_err(|error| io_error("Failed to inspect the request file", relative, &error))?;
    if !metadata.is_file() {
        return Err(
            path_not_allowed("Only request files can be used here").with_path(relative.to_owned())
        );
    }
    let file_name = path
        .file_name()
        .and_then(OsStr::to_str)
        .map(str::to_owned)
        .ok_or_else(|| path_not_allowed("Request file name is not valid UTF-8"))?;
    if !is_request_file_name(&file_name) {
        return Err(
            path_not_allowed("Only files ending in .ferro.json are request files")
                .with_path(relative.to_owned()),
        );
    }
    Ok((path, file_name))
}

fn resolve_parent_folder(guard: &WorkspaceGuard, relative: &str) -> FerroResult<PathBuf> {
    if relative.is_empty() {
        return Ok(guard.root().to_path_buf());
    }
    let path = guard.resolve_existing(relative)?;
    let metadata = fs::metadata(&path)
        .map_err(|error| io_error("Failed to inspect the workspace folder", relative, &error))?;
    if !metadata.is_dir() {
        return Err(
            path_not_allowed("The parent path is not a folder").with_path(relative.to_owned())
        );
    }
    Ok(path)
}

fn child_relative(guard: &WorkspaceGuard, parent: &Path, name: &str) -> FerroResult<String> {
    let parent_relative = guard.relative_from(parent)?;
    if parent_relative.is_empty() {
        Ok(name.to_owned())
    } else {
        Ok(format!("{parent_relative}/{name}"))
    }
}

fn ensure_absent(path: &Path, relative: &str, message: &str) -> FerroResult<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => Err(FerroError::new(ErrorCode::Conflict, message).with_path(relative.to_owned())),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(io_error(
            "Failed to inspect the workspace entry",
            relative,
            &error,
        )),
    }
}

fn request_too_large(relative: &str) -> FerroError {
    FerroError::new(
        ErrorCode::InvalidInput,
        "Request files must be 4 MiB or smaller",
    )
    .with_path(relative.to_owned())
}

fn parse_error(relative: &str, message: &str, detail: Option<String>) -> FerroError {
    let mut error = FerroError::new(ErrorCode::Parse, message).with_path(relative.to_owned());
    if let Some(detail) = detail {
        error = error.with_detail(detail);
    }
    error
}

fn modified_millis(metadata: &fs::Metadata) -> u64 {
    metadata
        .modified()
        .map_or_else(|_| now_millis(), system_time_millis)
}
