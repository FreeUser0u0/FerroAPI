//! Canonical FerroAPI directory export and CLI-only round-trip parsing.
//!
//! An export mirrors a workspace as canonical plain JSON: `*.ferro.json`
//! request files under their folders plus public environment files under
//! `.ferroapi/environments/`. Secrets are never exported. Parsing is shared by
//! the CLI so `ferro export` output can be imported back deterministically.

use std::collections::BTreeSet;
use std::ffi::OsString;
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::environment::EnvironmentFile;
use crate::models::import::{ImportFormat, ImportPlan, PlannedEnvironment, PlannedRequest};
use crate::models::request::RequestFile;
use crate::models::workspace::{NodeKind, TreeNode};
use crate::storage::atomic::{self, WriteMode};
use crate::storage::{
    ENVIRONMENT_SUFFIX, ENVIRONMENTS_DIR, MAX_ENVIRONMENT_FILE_BYTES, MAX_REQUEST_BYTES,
    METADATA_DIR, UTF8_BOM, WorkspaceFiles, display_path, environment_name_from_file_name,
    io_error, path_not_allowed, request_display_name, scan_tree,
};

const MAX_REQUESTS: usize = 2000;
const MAX_ENVIRONMENTS: usize = 1000;

/// Summary of one export run.
#[derive(Debug, Clone)]
pub struct ExportOutcome {
    pub request_count: u32,
    pub folder_count: u32,
    pub environments: Vec<String>,
    pub files: Vec<String>,
}

/// Whether a directory chosen as a CLI import source is a Ferro export.
///
/// Directories with `.ferroapi/` or at least one `.ferro.json` request are
/// treated as Ferro exports; anything else keeps the existing importer routing
/// (for example Bruno collection folders).
pub fn is_ferro_export_dir(path: &Path) -> bool {
    if fs::symlink_metadata(path.join(METADATA_DIR))
        .is_ok_and(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
    {
        return true;
    }
    scan_tree(path, false).is_ok_and(|outcome| outcome.request_count > 0)
}

/// Export a workspace as canonical plain-text files under `destination`.
///
/// The destination must be an absolute folder path outside the workspace and
/// must not contain `..` segments. Request and public environment files are
/// written atomically with 2-space JSON and a trailing newline. Secrets are
/// never read into the output.
pub fn export_workspace(
    files: &WorkspaceFiles,
    workspace_name: &str,
    destination: &Path,
) -> FerroResult<ExportOutcome> {
    let workspace_root = files.guard().root();
    let destination = validate_export_destination(workspace_root, destination)?;

    let tree = files.tree(workspace_name, false)?;
    let mut request_paths = Vec::new();
    let mut folder_count = 0_u32;
    collect_request_paths(&tree.nodes, &mut request_paths, &mut folder_count);

    // Read public environment files directly so secrets files are never opened.
    let public_environments = read_public_environments(workspace_root)?;
    let mut environments = Vec::new();
    let mut environment_files = Vec::new();
    for (name, file) in public_environments {
        let bytes = atomic::serialize_canonical(&file)?;
        if bytes.len() as u64 > MAX_ENVIRONMENT_FILE_BYTES {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "An environment file is too large to export",
            )
            .with_path(name.clone()));
        }
        environments.push(name.clone());
        environment_files.push((name, bytes));
    }

    fs::create_dir_all(&destination).map_err(|error| {
        io_error(
            "Failed to create the export destination",
            display_path(&destination),
            &error,
        )
    })?;

    let mut written = Vec::new();
    let mut request_count = 0_u32;
    for relative in request_paths {
        let loaded = files.load(&relative)?;
        let bytes = atomic::serialize_canonical(&loaded.request)?;
        if bytes.len() as u64 > MAX_REQUEST_BYTES {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "A request is too large to export",
            )
            .with_path(relative));
        }
        write_export_file(&destination, &relative, &bytes)?;
        written.push(relative);
        request_count = request_count.saturating_add(1);
    }

    for (name, bytes) in environment_files {
        let relative = format!("{METADATA_DIR}/{ENVIRONMENTS_DIR}/{name}{ENVIRONMENT_SUFFIX}");
        write_export_file(&destination, &relative, &bytes)?;
        written.push(relative);
    }

    written.sort();

    Ok(ExportOutcome {
        request_count,
        folder_count,
        environments,
        files: written,
    })
}

/// Parse a Ferro export directory into an import plan.
///
/// This is used only by the headless CLI. The plan format is a placeholder
/// chosen from the existing `ImportFormat` values so the GUI import contract
/// and its exhaustive matches stay unchanged; the CLI reports `"ferro"` as the
/// source format.
pub fn parse_export_dir(path: &Path) -> FerroResult<ImportPlan> {
    let root = fs::canonicalize(path).map_err(|error| match error.kind() {
        ErrorKind::NotFound => FerroError::new(ErrorCode::NotFound, "Import source was not found")
            .with_path(display_path(path)),
        _ => io_error(
            "Failed to resolve the export folder",
            display_path(path),
            &error,
        ),
    })?;
    let metadata = fs::metadata(&root).map_err(|error| {
        io_error(
            "Failed to inspect the export folder",
            display_path(&root),
            &error,
        )
    })?;
    if !metadata.is_dir() {
        return Err(
            path_not_allowed("The import source is not a folder").with_path(display_path(&root))
        );
    }

    let source_name = root
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("Ferro export")
        .to_owned();
    let mut plan = ImportPlan::new(ImportFormat::Postman, source_name);

    let outcome = scan_tree(&root, false)?;
    let mut request_paths = Vec::new();
    let mut ignored_folders = 0_u32;
    collect_request_paths(&outcome.nodes, &mut request_paths, &mut ignored_folders);
    if request_paths.len() > MAX_REQUESTS {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "This export contains more than 2000 requests",
        ));
    }

    let mut folders = BTreeSet::new();
    for relative in request_paths {
        let full = safe_join(&root, &relative)?;
        let bytes = read_bounded(&full, MAX_REQUEST_BYTES, "request", &relative)?;
        if bytes.starts_with(&UTF8_BOM) {
            return Err(FerroError::new(
                ErrorCode::Parse,
                "Exported request files must be UTF-8 without a byte-order mark",
            )
            .with_path(relative));
        }
        let request: RequestFile = serde_json::from_slice(&bytes).map_err(|error| {
            FerroError::new(
                ErrorCode::Parse,
                "The exported request file is not valid JSON",
            )
            .with_detail(format!("line {}, column {}", error.line(), error.column()))
            .with_path(relative.clone())
        })?;
        let folder = relative
            .rsplit_once('/')
            .map_or("", |(folder, _)| folder)
            .to_owned();
        let mut prefix = String::new();
        for segment in folder.split('/').filter(|segment| !segment.is_empty()) {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(segment);
            folders.insert(prefix.clone());
        }
        let file_name = relative.rsplit('/').next().unwrap_or(&relative);
        let name = request_display_name(file_name);
        plan.requests.push(PlannedRequest {
            folder,
            name,
            request,
        });
    }
    plan.folders = folders.into_iter().collect();

    parse_export_environments(&root, &mut plan)?;
    Ok(plan)
}

fn collect_request_paths(nodes: &[TreeNode], paths: &mut Vec<String>, folders: &mut u32) {
    for node in nodes {
        match node.kind {
            NodeKind::Folder => {
                *folders = folders.saturating_add(1);
                collect_request_paths(&node.children, paths, folders);
            }
            NodeKind::Request => paths.push(node.path.clone()),
        }
    }
}

fn validate_export_destination(workspace_root: &Path, destination: &Path) -> FerroResult<PathBuf> {
    if !destination.is_absolute() {
        return Err(
            path_not_allowed("Export destination must be an absolute path")
                .with_path(display_path(destination)),
        );
    }
    if destination
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(path_not_allowed("Export destination must not contain '..'")
            .with_path(display_path(destination)));
    }

    let mut existing = destination.to_path_buf();
    let mut missing: Vec<OsString> = Vec::new();
    loop {
        match fs::symlink_metadata(&existing) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() {
                    return Err(
                        path_not_allowed("Export destination must not use symbolic links")
                            .with_path(display_path(destination)),
                    );
                }
                if !metadata.is_dir() {
                    return Err(path_not_allowed("Export destination must be a folder")
                        .with_path(display_path(destination)));
                }
                break;
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                let Some(name) = existing.file_name() else {
                    return Err(path_not_allowed(
                        "Export destination has no existing parent folder",
                    )
                    .with_path(display_path(destination)));
                };
                missing.push(name.to_os_string());
                if !existing.pop() {
                    return Err(path_not_allowed(
                        "Export destination has no existing parent folder",
                    )
                    .with_path(display_path(destination)));
                }
            }
            Err(error) => {
                return Err(io_error(
                    "Failed to inspect the export destination",
                    display_path(&existing),
                    &error,
                ));
            }
        }
    }

    let canonical = fs::canonicalize(&existing).map_err(|error| {
        io_error(
            "Failed to resolve the export destination",
            display_path(&existing),
            &error,
        )
    })?;
    let mut normalized = canonical;
    for name in missing.iter().rev() {
        normalized.push(name);
    }
    if normalized == workspace_root || normalized.starts_with(workspace_root) {
        return Err(
            path_not_allowed("Export destination must be outside the workspace")
                .with_path(display_path(destination)),
        );
    }
    Ok(normalized)
}

fn write_export_file(destination: &Path, relative: &str, bytes: &[u8]) -> FerroResult<()> {
    let target = safe_join(destination, relative)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            io_error(
                "Failed to create an export folder",
                display_path(parent),
                &error,
            )
        })?;
    }
    atomic::write_atomic(&target, bytes, WriteMode::Replace).map_err(|error| {
        io_error(
            "Failed to write an export file",
            display_path(&target),
            &error,
        )
    })
}

fn parse_export_environments(root: &Path, plan: &mut ImportPlan) -> FerroResult<()> {
    for (name, file) in read_public_environments(root)? {
        plan.environments.push(PlannedEnvironment {
            name,
            values: file.values,
            secrets: Vec::new(),
        });
    }
    Ok(())
}

/// Read every public environment file under `.ferroapi/environments`.
///
/// Secret files, hidden entries, temporary files and names that do not follow
/// the environment naming rules are ignored and never opened.
fn read_public_environments(root: &Path) -> FerroResult<Vec<(String, EnvironmentFile)>> {
    let directory = root.join(METADATA_DIR).join(ENVIRONMENTS_DIR);
    match fs::symlink_metadata(&directory) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(
                    path_not_allowed("The environments path is not a regular folder")
                        .with_path(format!("{METADATA_DIR}/{ENVIRONMENTS_DIR}")),
                );
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(io_error(
                "Failed to inspect the environments folder",
                display_path(&directory),
                &error,
            ));
        }
    }

    let mut entries: Vec<(String, PathBuf, String)> = Vec::new();
    for entry in fs::read_dir(&directory).map_err(|error| {
        io_error(
            "Failed to read the environments folder",
            display_path(&directory),
            &error,
        )
    })? {
        let entry = entry.map_err(|error| {
            io_error(
                "Failed to read the environments folder",
                display_path(&directory),
                &error,
            )
        })?;
        let file_type = entry.file_type().map_err(|error| {
            io_error(
                "Failed to inspect an environment file",
                display_path(&entry.path()),
                &error,
            )
        })?;
        let file_name = entry.file_name();
        let Some(file_name) = file_name.to_str() else {
            continue;
        };
        let Some(name) = environment_name_from_file_name(file_name) else {
            continue;
        };
        if file_type.is_symlink() {
            return Err(
                path_not_allowed("Environment files must not be symbolic links")
                    .with_path(format!("{METADATA_DIR}/{ENVIRONMENTS_DIR}/{file_name}")),
            );
        }
        if !file_type.is_file() {
            continue;
        }
        entries.push((name, entry.path(), file_name.to_owned()));
    }
    entries.sort_by(|left, right| {
        left.0
            .to_lowercase()
            .cmp(&right.0.to_lowercase())
            .then_with(|| left.0.cmp(&right.0))
    });
    if entries.len() > MAX_ENVIRONMENTS {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "This export contains more than 1000 environments",
        ));
    }

    let mut environments = Vec::with_capacity(entries.len());
    for (name, path, file_name) in entries {
        let relative = format!("{METADATA_DIR}/{ENVIRONMENTS_DIR}/{file_name}");
        let bytes = read_bounded(&path, MAX_ENVIRONMENT_FILE_BYTES, "environment", &relative)?;
        if bytes.starts_with(&UTF8_BOM) {
            return Err(FerroError::new(
                ErrorCode::Parse,
                "Environment files must be UTF-8 without a byte-order mark",
            )
            .with_path(relative));
        }
        let file: EnvironmentFile = serde_json::from_slice(&bytes).map_err(|error| {
            FerroError::new(ErrorCode::Parse, "The environment file is not valid JSON")
                .with_detail(format!("line {}, column {}", error.line(), error.column()))
                .with_path(relative)
        })?;
        environments.push((name, file));
    }
    Ok(environments)
}

fn read_bounded(path: &Path, limit: u64, label: &str, relative: &str) -> FerroResult<Vec<u8>> {
    let metadata = fs::symlink_metadata(path).map_err(|error| {
        io_error(
            &format!("Failed to inspect an exported {label} file"),
            relative,
            &error,
        )
    })?;
    if metadata.file_type().is_symlink() {
        return Err(
            path_not_allowed(format!("Exported {label} files must not be symbolic links"))
                .with_path(relative.to_owned()),
        );
    }
    if !metadata.is_file() {
        return Err(
            path_not_allowed(format!("Exported {label} entries must be regular files"))
                .with_path(relative.to_owned()),
        );
    }
    if metadata.len() > limit {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            format!("The exported {label} file is too large"),
        )
        .with_detail(format!("Limit: {limit} bytes"))
        .with_path(relative.to_owned()));
    }
    fs::read(path).map_err(|error| {
        io_error(
            &format!("Failed to read an exported {label} file"),
            relative,
            &error,
        )
    })
}

fn safe_join(root: &Path, relative: &str) -> FerroResult<PathBuf> {
    if relative.is_empty() {
        return Err(path_not_allowed("Export path is empty"));
    }
    let mut path = root.to_path_buf();
    for segment in relative.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || segment.contains('\\')
            || segment.contains(':')
            || segment.contains('\0')
        {
            return Err(path_not_allowed("Export path is not a safe relative path")
                .with_path(relative.to_owned()));
        }
        path.push(segment);
    }
    Ok(path)
}
