use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::environment::EnvironmentValue;
use crate::models::import::{
    ImportApplyInput, ImportConflictPolicy, ImportPlan, ImportResult, ImportWarning, join,
};
use crate::storage::atomic::{self, WriteMode};
use crate::storage::environment::validate_values;
use crate::storage::{
    ENVIRONMENT_SECRETS_SUFFIX, ENVIRONMENT_SUFFIX, EnvironmentStore, MAX_REQUEST_BYTES, Workspace,
    WorkspaceFiles, io_error, path_not_allowed, sanitize_display_name, sanitize_environment_name,
};

/// Write a cached plan into the workspace.
pub fn apply(
    workspace: &Workspace,
    plan: &ImportPlan,
    input: &ImportApplyInput,
) -> FerroResult<ImportResult> {
    apply_with_files(workspace.files(), plan, input)
}

/// Write a cached plan using a read-only workspace files handle.
///
/// CLI imports use this entry point so they can apply without opening a
/// desktop workspace watcher or creating `.ferroapi/` metadata.
pub fn apply_with_files(
    files: &WorkspaceFiles,
    plan: &ImportPlan,
    input: &ImportApplyInput,
) -> FerroResult<ImportResult> {
    let guard = files.guard();
    let destination = if input.destination.is_empty() {
        guard.root().to_path_buf()
    } else {
        let path = guard.resolve_existing(&input.destination)?;
        if !path.is_dir() {
            return Err(path_not_allowed("The import destination is not a folder"));
        }
        path
    };

    let mut folders: HashMap<String, PathBuf> = HashMap::new();
    let mut result = ImportResult {
        created: 0,
        overwritten: 0,
        skipped: 0,
        environments: Vec::new(),
        errors: Vec::new(),
        first_request: None,
    };

    for request in &plan.requests {
        let folder_path = match ensure_folder(&mut folders, &destination, &request.folder) {
            Ok(path) => path,
            Err(error) => {
                result.errors.push(ImportWarning::new(
                    join(&input.destination, &request.folder),
                    error.message,
                ));
                continue;
            }
        };
        let name = match sanitize_display_name(&request.name) {
            Ok(name) => name,
            Err(error) => {
                result.errors.push(ImportWarning::new(
                    join(&request.folder, &request.name),
                    error.message,
                ));
                continue;
            }
        };
        let file_name = format!("{name}.ferro.json");
        let (target_name, exists) = match find_collision(&folder_path, &file_name) {
            Ok(Some(existing)) => match input.policy {
                ImportConflictPolicy::Skip => {
                    result.skipped += 1;
                    continue;
                }
                ImportConflictPolicy::Overwrite => (existing, true),
                ImportConflictPolicy::Rename => match available_file_name(&folder_path, &name) {
                    Ok(name) => (format!("{name}.ferro.json"), false),
                    Err(error) => {
                        result
                            .errors
                            .push(ImportWarning::new(&request.name, error.message));
                        continue;
                    }
                },
            },
            Ok(None) => (file_name, false),
            Err(error) => {
                result
                    .errors
                    .push(ImportWarning::new(&request.name, error.message));
                continue;
            }
        };
        let target = folder_path.join(&target_name);
        let relative = match guard.relative_from(&target) {
            Ok(relative) => relative,
            Err(error) => {
                result
                    .errors
                    .push(ImportWarning::new(&request.name, error.message));
                continue;
            }
        };
        let bytes = match atomic::serialize_canonical(&request.request) {
            Ok(bytes) => bytes,
            Err(error) => {
                result
                    .errors
                    .push(ImportWarning::new(&relative, error.message));
                continue;
            }
        };
        if bytes.len() as u64 > MAX_REQUEST_BYTES {
            result.errors.push(ImportWarning::new(
                &relative,
                "The request is larger than 4 MiB",
            ));
            continue;
        }
        let hash = atomic::hash_bytes(&bytes);
        files.suppression().record_write(&relative, &hash);
        if let Err(error) = atomic::write_atomic(
            &target,
            &bytes,
            if exists {
                WriteMode::Replace
            } else {
                WriteMode::CreateNew
            },
        ) {
            result.errors.push(ImportWarning::new(
                &relative,
                format!("Failed to write the request: {error}"),
            ));
            continue;
        }
        if exists {
            result.overwritten += 1;
        } else {
            result.created += 1;
        }
        if result.first_request.is_none() {
            result.first_request = Some(relative);
        }
    }

    if input.include_environments && !plan.environments.is_empty() {
        let store = EnvironmentStore::new(files.guard().root())?;
        apply_environments(&store, plan, input, &mut result);
    }

    Ok(result)
}

fn ensure_folder(
    cache: &mut HashMap<String, PathBuf>,
    destination: &Path,
    folder: &str,
) -> FerroResult<PathBuf> {
    if folder.is_empty() {
        return Ok(destination.to_path_buf());
    }
    if let Some(path) = cache.get(folder) {
        return Ok(path.clone());
    }
    let mut current = destination.to_path_buf();
    for segment in folder.split('/') {
        let segment = sanitize_display_name(segment)?;
        current.push(segment);
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(FerroError::new(
                        ErrorCode::Conflict,
                        "A file already uses the folder name from this import",
                    )
                    .with_path(current.to_string_lossy()));
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                fs::create_dir(&current).map_err(|error| {
                    io_error(
                        "Failed to create an import folder",
                        current.to_string_lossy(),
                        &error,
                    )
                })?;
            }
            Err(error) => {
                return Err(io_error(
                    "Failed to inspect an import folder",
                    current.to_string_lossy(),
                    &error,
                ));
            }
        }
    }
    cache.insert(folder.to_owned(), current.clone());
    Ok(current)
}

/// Case-insensitive collision lookup that returns the existing file name.
fn find_collision(folder: &Path, file_name: &str) -> FerroResult<Option<String>> {
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(io_error(
                "Failed to inspect the import folder",
                folder.to_string_lossy(),
                &error,
            ));
        }
    };
    let needle = file_name.to_lowercase();
    for entry in entries {
        let entry = entry.map_err(|error| {
            io_error(
                "Failed to inspect the import folder",
                folder.to_string_lossy(),
                &error,
            )
        })?;
        if let Some(candidate) = entry.file_name().to_str()
            && candidate.to_lowercase() == needle
        {
            return Ok(Some(candidate.to_owned()));
        }
    }
    Ok(None)
}

fn available_file_name(folder: &Path, base: &str) -> FerroResult<String> {
    for index in 2..=9999_u32 {
        let candidate = format!("{base} ({index})");
        if find_collision(folder, &format!("{candidate}.ferro.json"))?.is_none() {
            return Ok(candidate);
        }
    }
    Err(FerroError::new(
        ErrorCode::Conflict,
        "Could not find an available name for the imported request",
    ))
}

fn apply_environments(
    store: &EnvironmentStore,
    plan: &ImportPlan,
    input: &ImportApplyInput,
    result: &mut ImportResult,
) {
    let existing = store.list().unwrap_or_default();
    for planned in &plan.environments {
        let name = match sanitize_environment_name(&planned.name) {
            Ok(name) => name,
            Err(error) => {
                result
                    .errors
                    .push(ImportWarning::new(&planned.name, error.message));
                continue;
            }
        };
        let values = deduplicated(&planned.values);
        let secrets = deduplicated(&planned.secrets);
        let current = existing
            .iter()
            .find(|environment| environment.name.eq_ignore_ascii_case(&name))
            .map(|environment| environment.name.clone());
        let (target, existed) = match current {
            Some(current) => match input.policy {
                ImportConflictPolicy::Skip => {
                    result.skipped += 1;
                    continue;
                }
                ImportConflictPolicy::Overwrite => (current, true),
                ImportConflictPolicy::Rename => match available_environment_name(store, &name) {
                    Ok(name) => (name, false),
                    Err(error) => {
                        result.errors.push(ImportWarning::new(&name, error.message));
                        continue;
                    }
                },
            },
            None => (name, false),
        };
        if let Err(error) = validate_values(&values).and_then(|()| validate_values(&secrets)) {
            result
                .errors
                .push(ImportWarning::new(&target, error.message));
            continue;
        }
        let mut created = false;
        let loaded = match store.load(&target) {
            Ok(loaded) => loaded,
            Err(_) => match store.create(&target) {
                Ok(loaded) => {
                    created = true;
                    loaded
                }
                Err(error) => {
                    result
                        .errors
                        .push(ImportWarning::new(&target, error.message));
                    continue;
                }
            },
        };
        match store.save(
            &target,
            &values,
            &secrets,
            &loaded.hash,
            loaded.secret_hash.as_deref(),
            true,
        ) {
            Ok(_) => {
                if existed {
                    result.overwritten += 1;
                } else {
                    result.created += 1;
                }
                result.environments.push(target);
            }
            Err(error) => {
                if created {
                    remove_created_environment_files(store, &target);
                }
                result
                    .errors
                    .push(ImportWarning::new(&target, error.message));
            }
        }
    }
}

/// Remove the files of an environment that this apply run created.
fn remove_created_environment_files(store: &EnvironmentStore, name: &str) {
    let directory = store.directory();
    let _ = fs::remove_file(directory.join(format!("{name}{ENVIRONMENT_SUFFIX}")));
    let _ = fs::remove_file(directory.join(format!(
        "{name}{ENVIRONMENT_SECRETS_SUFFIX}{ENVIRONMENT_SUFFIX}"
    )));
}

fn available_environment_name(store: &EnvironmentStore, base: &str) -> FerroResult<String> {
    let existing = store.list()?;
    let mut names: HashSet<String> = existing
        .into_iter()
        .map(|environment| environment.name.to_lowercase())
        .collect();
    for index in 2..=9999_u32 {
        let candidate = format!("{base} ({index})");
        if names.insert(candidate.to_lowercase()) {
            return Ok(candidate);
        }
    }
    Err(FerroError::new(
        ErrorCode::Conflict,
        "Could not find an available environment name",
    ))
}

fn deduplicated(values: &[EnvironmentValue]) -> Vec<EnvironmentValue> {
    let mut seen = HashSet::new();
    values
        .iter()
        .filter(|value| !value.key.trim().is_empty() && seen.insert(value.key.clone()))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use std::fs;

    use crate::models::environment::EnvironmentValue;
    use crate::models::import::{
        ImportApplyInput, ImportConflictPolicy, ImportFormat, ImportPlan, PlannedEnvironment,
        PlannedRequest,
    };
    use crate::models::request::RequestFile;
    use crate::storage::Workspace;

    fn workspace() -> (tempfile::TempDir, Workspace) {
        let directory = tempfile::tempdir().expect("tempdir");
        let (workspace, _) = Workspace::open(directory.path(), |_| {}).expect("workspace");
        (directory, workspace)
    }

    fn plan(name: &str) -> ImportPlan {
        let mut plan = ImportPlan::new(ImportFormat::Curl, "Demo".to_owned());
        plan.folders.push("Api".to_owned());
        plan.requests.push(PlannedRequest {
            folder: "Api".to_owned(),
            name: name.to_owned(),
            request: RequestFile::default(),
        });
        plan
    }

    fn input(policy: ImportConflictPolicy) -> ImportApplyInput {
        ImportApplyInput {
            import_id: "import".to_owned(),
            destination: String::new(),
            policy,
            include_environments: false,
        }
    }

    fn apply_cached_plan(
        workspace: &Workspace,
        plan: &ImportPlan,
        input: &ImportApplyInput,
    ) -> crate::error::FerroResult<crate::models::import::ImportResult> {
        super::apply(workspace, plan, input)
    }

    #[test]
    fn applies_a_plan_and_reuses_existing_folders() {
        let (directory, workspace) = workspace();
        let result = apply_cached_plan(
            &workspace,
            &plan("Ping"),
            &input(ImportConflictPolicy::Skip),
        )
        .expect("apply");
        assert_eq!(result.created, 1);
        assert_eq!(result.first_request.as_deref(), Some("Api/Ping.ferro.json"));
        assert!(directory.path().join("Api/Ping.ferro.json").is_file());

        let result = apply_cached_plan(
            &workspace,
            &plan("Ping"),
            &input(ImportConflictPolicy::Skip),
        )
        .expect("second apply");
        assert_eq!(result.skipped, 1);
    }

    #[test]
    fn overwrites_and_renames_existing_requests() {
        let (directory, workspace) = workspace();
        apply_cached_plan(
            &workspace,
            &plan("Ping"),
            &input(ImportConflictPolicy::Skip),
        )
        .expect("first");
        let result = apply_cached_plan(
            &workspace,
            &plan("Ping"),
            &input(ImportConflictPolicy::Overwrite),
        )
        .expect("overwrite");
        assert_eq!(result.overwritten, 1);

        let result = apply_cached_plan(
            &workspace,
            &plan("Ping"),
            &input(ImportConflictPolicy::Rename),
        )
        .expect("rename");
        assert_eq!(result.created, 1);
        assert!(directory.path().join("Api/Ping (2).ferro.json").is_file());
    }

    #[test]
    fn invalid_environment_keys_do_not_leave_empty_files() {
        let (_directory, workspace) = workspace();
        let mut plan = ImportPlan::new(ImportFormat::PostmanEnvironment, "Bad env".to_owned());
        plan.environments.push(PlannedEnvironment {
            name: "Bad env".to_owned(),
            values: vec![EnvironmentValue {
                key: "bad/key".to_owned(),
                value: "value".to_owned(),
                enabled: true,
            }],
            secrets: Vec::new(),
        });
        plan.environments.push(PlannedEnvironment {
            name: "Good env".to_owned(),
            values: vec![EnvironmentValue {
                key: "base_url".to_owned(),
                value: "https://example.test".to_owned(),
                enabled: true,
            }],
            secrets: Vec::new(),
        });
        let mut input = input(ImportConflictPolicy::Skip);
        input.include_environments = true;

        let result = apply_cached_plan(&workspace, &plan, &input).expect("apply");
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.message.contains("template variable grammar")),
            "expected a key grammar error, got {:?}",
            result.errors
        );
        assert_eq!(result.created, 1);
        assert_eq!(result.environments, vec!["Good env".to_owned()]);

        let store = workspace.environment_store().expect("store");
        let names: Vec<String> = store
            .list()
            .expect("list")
            .into_iter()
            .map(|environment| environment.name)
            .collect();
        assert_eq!(names, vec!["Good env".to_owned()]);
        assert!(!store.directory().join("Bad env.json").exists());
        assert!(!store.directory().join("Bad env.secrets.json").exists());
    }

    #[test]
    fn rejects_a_missing_destination() {
        let (_directory, workspace) = workspace();
        let mut input = input(ImportConflictPolicy::Skip);
        input.destination = "missing".to_owned();
        let error = apply_cached_plan(&workspace, &plan("Ping"), &input).expect_err("rejected");
        assert_eq!(error.code, crate::error::ErrorCode::NotFound);
    }

    #[test]
    fn imported_requests_are_canonical_json() {
        let (directory, workspace) = workspace();
        apply_cached_plan(
            &workspace,
            &plan("Ping"),
            &input(ImportConflictPolicy::Skip),
        )
        .expect("apply");
        let bytes = fs::read(directory.path().join("Api/Ping.ferro.json")).expect("read");
        assert!(bytes.ends_with(b"\n"));
        assert!(String::from_utf8_lossy(&bytes).contains("\"transport\": \"http\""));
    }
}
