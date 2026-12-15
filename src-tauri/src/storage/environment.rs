//! Environment files: public values, secrets, and merged lookups.
//!
//! An environment is `<name>.json` inside `.ferroapi/environments/`; its
//! optional secrets live in `<name>.secrets.json`. Every operation validates
//! the name, rejects symbolic links and keeps the canonical parent inside the
//! environments folder.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::environment::{
    EnvironmentFile, EnvironmentSummary, EnvironmentValue, LoadedEnvironment,
};
use crate::template::{VariableValue, VariableValues};

use super::atomic::{self, WriteMode};
use super::guard::WorkspaceGuard;
use super::naming::{
    ENVIRONMENT_SECRETS_SUFFIX, ENVIRONMENT_SUFFIX, environment_name_from_file_name,
    sanitize_environment_name,
};
use super::{
    METADATA_DIR, UTF8_BOM, display_path, io_error, now_millis, path_not_allowed,
    system_time_millis,
};

/// Directory that holds environment files, relative to `.ferroapi`.
pub const ENVIRONMENTS_DIR: &str = "environments";
/// Largest environment or secrets file that can be loaded, in bytes.
pub const MAX_ENVIRONMENT_FILE_BYTES: u64 = 1024 * 1024;
/// Message used when a save is based on stale environment contents.
pub const ENVIRONMENT_CONFLICT_MESSAGE: &str = "Environment changed on disk since it was loaded";
/// Message used when a create collides with an existing environment.
const CREATE_CONFLICT_MESSAGE: &str = "An environment with this name already exists";

/// Filesystem service for environments of one canonical workspace.
#[derive(Debug, Clone)]
pub struct EnvironmentStore {
    root: PathBuf,
}

impl EnvironmentStore {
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

    /// Environments folder, whether or not it exists yet.
    pub fn directory(&self) -> PathBuf {
        self.root.join(METADATA_DIR).join(ENVIRONMENTS_DIR)
    }

    /// Validated display name for a user-provided environment name.
    pub fn canonical_name(&self, name: &str) -> FerroResult<String> {
        sanitize_environment_name(name)
    }

    /// List public environment summaries, sorted case-insensitively.
    pub fn list(&self) -> FerroResult<Vec<EnvironmentSummary>> {
        let Some(directory) = self.environment_directory(false)? else {
            return Ok(Vec::new());
        };
        let entries = fs::read_dir(&directory).map_err(|error| {
            io_error(
                "Failed to read the environments folder",
                display_path(&directory),
                &error,
            )
        })?;
        let mut summaries = Vec::new();
        for entry in entries {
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
            if !file_type.is_file() {
                continue;
            }
            let file_name = entry.file_name();
            let Some(file_name) = file_name.to_str() else {
                continue;
            };
            let Some(name) = environment_name_from_file_name(file_name) else {
                continue;
            };
            let public = entry.path();
            let secret = environment_file_path(&directory, &name, true);
            let loaded = self.load_paths(&name, &public, &secret)?;
            summaries.push(EnvironmentSummary {
                name,
                value_count: u32::try_from(loaded.values.len()).unwrap_or(u32::MAX),
                secret_count: u32::try_from(loaded.secrets.len()).unwrap_or(u32::MAX),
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

    /// Load one environment and its secrets.
    pub fn load(&self, name: &str) -> FerroResult<LoadedEnvironment> {
        let name = sanitize_environment_name(name)?;
        let Some(directory) = self.environment_directory(false)? else {
            return Err(not_found(&name));
        };
        let public = environment_file_path(&directory, &name, false);
        let secret = environment_file_path(&directory, &name, true);
        self.load_paths(&name, &public, &secret)
    }

    /// Create an empty environment, never overwriting an existing file.
    pub fn create(&self, name: &str) -> FerroResult<LoadedEnvironment> {
        let name = sanitize_environment_name(name)?;
        let Some(directory) = self.environment_directory(true)? else {
            return Err(io_error_message(
                "Failed to create the environments folder",
                self.directory(),
            ));
        };
        let public = environment_file_path(&directory, &name, false);
        let secret = environment_file_path(&directory, &name, true);
        ensure_absent(&public)?;
        ensure_absent(&secret)?;
        let bytes = atomic::serialize_canonical(&EnvironmentFile::default())?;
        if bytes.len() as u64 > MAX_ENVIRONMENT_FILE_BYTES {
            return Err(file_too_large(&public));
        }
        atomic::write_atomic(&public, &bytes, WriteMode::CreateNew).map_err(|error| match error
            .kind()
        {
            ErrorKind::AlreadyExists => {
                FerroError::new(ErrorCode::Conflict, CREATE_CONFLICT_MESSAGE)
                    .with_path(display_path(&public))
            }
            _ => io_error(
                "Failed to create the environment file",
                display_path(&public),
                &error,
            ),
        })?;
        self.load_paths(&name, &public, &secret)
    }

    /// Save public and secret values with conflict detection.
    #[allow(clippy::too_many_arguments)]
    pub fn save(
        &self,
        name: &str,
        values: &[EnvironmentValue],
        secrets: &[EnvironmentValue],
        base_hash: &str,
        secret_base_hash: Option<&str>,
        force: bool,
    ) -> FerroResult<LoadedEnvironment> {
        let name = sanitize_environment_name(name)?;
        validate_values(values)?;
        validate_values(secrets)?;
        let Some(directory) = self.environment_directory(false)? else {
            return Err(not_found(&name));
        };
        let public = environment_file_path(&directory, &name, false);
        let secret = environment_file_path(&directory, &name, true);

        let (public_bytes, _) =
            read_environment_bytes(&public, true)?.ok_or_else(|| not_found(&name))?;
        let current_hash = atomic::hash_bytes(&public_bytes);
        if !force && current_hash != base_hash {
            return Err(conflict(&name));
        }

        let existing_secret = read_environment_bytes(&secret, false)?;
        if !force {
            let secret_matches = match (secret_base_hash, existing_secret.as_ref()) {
                (None, None) => true,
                (Some(base), Some((bytes, _))) => {
                    let current = atomic::hash_bytes(bytes);
                    current == base
                }
                _ => false,
            };
            if !secret_matches {
                return Err(conflict(&name));
            }
        }

        let public_extra = parse_extra(&public_bytes);
        let secret_extra = existing_secret
            .as_ref()
            .map(|(bytes, _)| parse_extra(bytes))
            .unwrap_or_default();

        let public_file = EnvironmentFile {
            version: 1,
            values: values.to_vec(),
            extra: public_extra,
        };
        let public_output = atomic::serialize_canonical(&public_file)?;
        if public_output.len() as u64 > MAX_ENVIRONMENT_FILE_BYTES {
            return Err(file_too_large(&public));
        }
        let secret_output = if secrets.is_empty() {
            None
        } else {
            let secret_file = EnvironmentFile {
                version: 1,
                values: secrets.to_vec(),
                extra: secret_extra,
            };
            let bytes = atomic::serialize_canonical(&secret_file)?;
            if bytes.len() as u64 > MAX_ENVIRONMENT_FILE_BYTES {
                return Err(file_too_large(&secret));
            }
            Some(bytes)
        };

        atomic::write_atomic(&public, &public_output, WriteMode::Replace).map_err(|error| {
            io_error(
                "Failed to save the environment file",
                display_path(&public),
                &error,
            )
        })?;
        match secret_output {
            Some(bytes) => {
                atomic::write_atomic(&secret, &bytes, WriteMode::Replace).map_err(|error| {
                    io_error(
                        "Failed to save the environment secrets",
                        display_path(&secret),
                        &error,
                    )
                })?;
            }
            None => match fs::remove_file(&secret) {
                Ok(()) => {}
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(io_error(
                        "Failed to remove the environment secrets",
                        display_path(&secret),
                        &error,
                    ));
                }
            },
        }

        self.load_paths(&name, &public, &secret)
    }

    /// Move an environment and its secrets to the OS Recycle Bin.
    ///
    /// Returns the canonical display name of the deleted environment.
    pub fn delete(&self, name: &str) -> FerroResult<String> {
        let name = sanitize_environment_name(name)?;
        let Some(directory) = self.environment_directory(false)? else {
            return Err(not_found(&name));
        };
        let public = environment_file_path(&directory, &name, false);
        let secret = environment_file_path(&directory, &name, true);
        if ensure_deletable(&public)?.is_none() {
            return Err(not_found(&name));
        }
        let secret_exists = ensure_deletable(&secret)?.is_some();
        trash::delete(&public).map_err(|error| {
            FerroError::new(ErrorCode::Io, "Failed to move the environment to the trash")
                .with_detail(error.to_string())
                .with_path(display_path(&public))
        })?;
        if secret_exists {
            trash::delete(&secret).map_err(|error| {
                FerroError::new(
                    ErrorCode::Io,
                    "Failed to move the environment secrets to the trash",
                )
                .with_detail(error.to_string())
                .with_path(display_path(&secret))
            })?;
        }
        Ok(name)
    }

    /// Merged enabled values for template resolution.
    ///
    /// Public values are inserted first; secret values override them. The last
    /// enabled value for a duplicate key wins.
    pub fn merged_enabled_values(&self, name: &str) -> FerroResult<(String, VariableValues)> {
        let loaded = self.load(name)?;
        let mut merged = VariableValues::new();
        for value in loaded.values.iter().filter(|value| value.enabled) {
            merged.insert(
                value.key.clone(),
                VariableValue {
                    value: value.value.clone(),
                    secret: false,
                },
            );
        }
        for value in loaded.secrets.iter().filter(|value| value.enabled) {
            merged.insert(
                value.key.clone(),
                VariableValue {
                    value: value.value.clone(),
                    secret: true,
                },
            );
        }
        Ok((loaded.name, merged))
    }

    fn load_paths(
        &self,
        name: &str,
        public: &Path,
        secret: &Path,
    ) -> FerroResult<LoadedEnvironment> {
        let Some((public_bytes, public_modified)) = read_environment_bytes(public, true)? else {
            return Err(not_found(name));
        };
        let public_file = parse_environment(public, &public_bytes)?;
        let secret_file = match read_environment_bytes(secret, false)? {
            Some((bytes, _)) => {
                let file = parse_environment(secret, &bytes)?;
                Some((bytes, file))
            }
            None => None,
        };
        Ok(LoadedEnvironment {
            name: name.to_owned(),
            hash: atomic::hash_bytes(&public_bytes),
            secret_hash: secret_file
                .as_ref()
                .map(|(bytes, _)| atomic::hash_bytes(bytes)),
            modified_at: public_modified,
            values: public_file.values,
            secrets: secret_file.map_or_else(Vec::new, |(_, file)| file.values),
        })
    }

    fn environment_directory(&self, create: bool) -> FerroResult<Option<PathBuf>> {
        let metadata_dir = self.root.join(METADATA_DIR);
        let Some(metadata_dir) =
            prepare_directory(&metadata_dir, create, "workspace metadata folder")?
        else {
            return Ok(None);
        };
        let directory = metadata_dir.join(ENVIRONMENTS_DIR);
        let Some(directory) = prepare_directory(&directory, create, "environments folder")? else {
            return Ok(None);
        };
        let canonical = fs::canonicalize(&directory).map_err(|error| {
            io_error(
                "Failed to resolve the environments folder",
                display_path(&directory),
                &error,
            )
        })?;
        if !canonical.starts_with(&self.root) {
            return Err(
                path_not_allowed("The environments folder is outside the workspace")
                    .with_path(display_path(&canonical)),
            );
        }
        Ok(Some(canonical))
    }
}

fn environment_file_path(directory: &Path, name: &str, secret: bool) -> PathBuf {
    if secret {
        directory.join(format!(
            "{name}{ENVIRONMENT_SECRETS_SUFFIX}{ENVIRONMENT_SUFFIX}"
        ))
    } else {
        directory.join(format!("{name}{ENVIRONMENT_SUFFIX}"))
    }
}

fn prepare_directory(path: &Path, create: bool, label: &str) -> FerroResult<Option<PathBuf>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(
                    path_not_allowed(format!("The {label} is not a regular folder"))
                        .with_path(display_path(path)),
                );
            }
            Ok(Some(path.to_path_buf()))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            if !create {
                return Ok(None);
            }
            match fs::create_dir(path) {
                Ok(()) => {}
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                Err(error) => {
                    return Err(io_error(
                        "Failed to create the environments folder",
                        display_path(path),
                        &error,
                    ));
                }
            }
            let metadata = fs::symlink_metadata(path).map_err(|error| {
                io_error(
                    "Failed to inspect the environments folder",
                    display_path(path),
                    &error,
                )
            })?;
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(
                    path_not_allowed(format!("The {label} is not a regular folder"))
                        .with_path(display_path(path)),
                );
            }
            Ok(Some(path.to_path_buf()))
        }
        Err(error) => Err(io_error(
            "Failed to inspect the environments folder",
            display_path(path),
            &error,
        )),
    }
}

/// Read raw bytes of an environment file after safety and size checks.
///
/// `required` controls whether a missing file is `NOT_FOUND` or `None`.
fn read_environment_bytes(path: &Path, required: bool) -> FerroResult<Option<(Vec<u8>, u64)>> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            if required {
                return Err(
                    FerroError::new(ErrorCode::NotFound, "Environment was not found")
                        .with_path(display_path(path)),
                );
            }
            return Ok(None);
        }
        Err(error) => {
            return Err(io_error(
                "Failed to inspect the environment file",
                display_path(path),
                &error,
            ));
        }
    };
    if metadata.file_type().is_symlink() {
        return Err(
            path_not_allowed("Environment files must not be symbolic links")
                .with_path(display_path(path)),
        );
    }
    if !metadata.is_file() {
        return Err(
            path_not_allowed("The environment target is not a regular file")
                .with_path(display_path(path)),
        );
    }
    if metadata.len() > MAX_ENVIRONMENT_FILE_BYTES {
        return Err(file_too_large(path));
    }
    let bytes = fs::read(path).map_err(|error| {
        io_error(
            "Failed to read the environment file",
            display_path(path),
            &error,
        )
    })?;
    if bytes.len() as u64 > MAX_ENVIRONMENT_FILE_BYTES {
        return Err(file_too_large(path));
    }
    let modified_at = metadata
        .modified()
        .map_or_else(|_| now_millis(), system_time_millis);
    Ok(Some((bytes, modified_at)))
}

fn parse_environment(path: &Path, bytes: &[u8]) -> FerroResult<EnvironmentFile> {
    if bytes.starts_with(&UTF8_BOM) {
        return Err(FerroError::new(
            ErrorCode::Parse,
            "Environment files must be UTF-8 without a byte-order mark",
        )
        .with_path(display_path(path)));
    }
    serde_json::from_slice(bytes).map_err(|error| {
        FerroError::new(ErrorCode::Parse, "Environment file is not valid JSON")
            // Serde can quote the offending value, which may be a secret.
            // Report the position only so errors never contain file content.
            .with_detail(format!("line {}, column {}", error.line(), error.column()))
            .with_path(display_path(path))
    })
}

fn parse_extra(bytes: &[u8]) -> serde_json::Map<String, serde_json::Value> {
    serde_json::from_slice::<EnvironmentFile>(bytes)
        .map_or_else(|_| serde_json::Map::new(), |file| file.extra)
}

fn ensure_absent(path: &Path) -> FerroResult<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() {
                Err(
                    path_not_allowed("Environment files must not be symbolic links")
                        .with_path(display_path(path)),
                )
            } else if !metadata.is_file() {
                Err(
                    path_not_allowed("The environment target is not a regular file")
                        .with_path(display_path(path)),
                )
            } else {
                Err(
                    FerroError::new(ErrorCode::Conflict, CREATE_CONFLICT_MESSAGE)
                        .with_path(display_path(path)),
                )
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(io_error(
            "Failed to inspect the environment file",
            display_path(path),
            &error,
        )),
    }
}

fn ensure_deletable(path: &Path) -> FerroResult<Option<()>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() {
                return Err(
                    path_not_allowed("Environment files must not be symbolic links")
                        .with_path(display_path(path)),
                );
            }
            if !metadata.is_file() {
                return Err(
                    path_not_allowed("The environment target is not a regular file")
                        .with_path(display_path(path)),
                );
            }
            Ok(Some(()))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(io_error(
            "Failed to inspect the environment file",
            display_path(path),
            &error,
        )),
    }
}

fn validate_values(values: &[EnvironmentValue]) -> FerroResult<()> {
    for value in values {
        if value.key.is_empty() {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "Environment keys cannot be empty",
            ));
        }
        if !crate::template::is_valid_variable_name(&value.key) {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "Environment keys must match the template variable grammar",
            ));
        }
    }
    Ok(())
}

fn not_found(name: &str) -> FerroError {
    FerroError::new(ErrorCode::NotFound, "Environment was not found").with_path(name)
}

fn conflict(name: &str) -> FerroError {
    FerroError::new(ErrorCode::Conflict, ENVIRONMENT_CONFLICT_MESSAGE).with_path(name)
}

fn file_too_large(path: &Path) -> FerroError {
    FerroError::new(
        ErrorCode::InvalidInput,
        "Environment files must be 1 MiB or smaller",
    )
    .with_path(display_path(path))
}

fn io_error_message(message: &str, path: PathBuf) -> FerroError {
    FerroError::new(ErrorCode::Io, message).with_path(display_path(&path))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::{EnvironmentStore, MAX_ENVIRONMENT_FILE_BYTES};
    use crate::error::ErrorCode;
    use crate::models::environment::EnvironmentValue;

    fn value(key: &str, value: &str, enabled: bool) -> EnvironmentValue {
        EnvironmentValue {
            key: key.to_owned(),
            value: value.to_owned(),
            enabled,
        }
    }

    #[test]
    fn create_load_and_merged_values_round_trip() {
        let directory = tempfile::tempdir().expect("workspace");
        let store = EnvironmentStore::new(directory.path()).expect("store");
        let created = store.create("dev").expect("create");
        assert_eq!(created.name, "dev");
        assert!(created.values.is_empty());
        assert_eq!(created.secret_hash, None);
        let path = store.directory().join("dev.json");
        assert_eq!(
            fs::read_to_string(&path).expect("public"),
            "{\n  \"version\": 1,\n  \"values\": []\n}\n"
        );

        let loaded = store.load("dev").expect("load");
        let saved = store
            .save(
                "dev",
                &[
                    value("base", "https://api.test", true),
                    value("base", "https://second.test", true),
                    value("off", "ignored", false),
                ],
                &[value("token", "secret", true)],
                &loaded.hash,
                None,
                false,
            )
            .expect("save");
        assert_eq!(saved.values.len(), 3);
        assert_eq!(saved.secrets.len(), 1);

        let (name, merged) = store.merged_enabled_values("dev").expect("merged");
        assert_eq!(name, "dev");
        assert_eq!(
            merged.get("base").map(|v| v.value.as_str()),
            Some("https://second.test")
        );
        assert_eq!(merged.get("token").map(|v| v.secret), Some(true));
        assert!(!merged.contains_key("off"));
    }

    #[test]
    fn oversized_files_are_rejected() {
        let directory = tempfile::tempdir().expect("workspace");
        let store = EnvironmentStore::new(directory.path()).expect("store");
        store.create("dev").expect("create");
        let path = store.directory().join("dev.json");
        let oversized = vec![b'a'; MAX_ENVIRONMENT_FILE_BYTES as usize + 1];
        fs::write(&path, oversized).expect("write");
        let error = store.load("dev").expect_err("oversized");
        assert_eq!(error.code, ErrorCode::InvalidInput);
    }

    #[test]
    fn names_are_sanitized_before_use() {
        let directory = tempfile::tempdir().expect("workspace");
        let store = EnvironmentStore::new(directory.path()).expect("store");
        store.create(" staging.json ").expect("create");
        let loaded = store.load("staging").expect("load");
        assert_eq!(loaded.name, "staging");
        assert!(store.directory().join("staging.json").is_file());
        assert!(!store.directory().join("staging.json.json").exists());
    }
}
