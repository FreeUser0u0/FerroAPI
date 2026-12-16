//! Machine-local preferences stored as `settings.json`.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::settings::AppSettings;

use super::atomic::{self, WriteMode};
use super::{display_path, io_error};

/// Name of the settings file inside the app-config directory.
pub const SETTINGS_FILE: &str = "settings.json";
/// Largest settings file that can be loaded or written, in bytes.
pub const MAX_SETTINGS_BYTES: u64 = 16 * 1024;

/// Reads and writes `settings.json` for one app-config directory.
#[derive(Debug, Clone)]
pub struct SettingsStore {
    directory: PathBuf,
}

impl SettingsStore {
    /// Create the store for an app-config directory.
    pub fn new(directory: impl Into<PathBuf>) -> Self {
        Self {
            directory: directory.into(),
        }
    }

    /// Settings file path.
    pub fn path(&self) -> PathBuf {
        self.directory.join(SETTINGS_FILE)
    }

    /// Load settings, returning defaults when the file does not exist.
    pub fn load(&self) -> FerroResult<AppSettings> {
        let path = self.path();
        let metadata = match fs::metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Ok(AppSettings::default());
            }
            Err(error) => {
                return Err(io_error(
                    "Failed to inspect the settings file",
                    display_path(&path),
                    &error,
                ));
            }
        };
        if !metadata.is_file() {
            return Err(
                FerroError::new(ErrorCode::Parse, "Settings path is not a file")
                    .with_path(display_path(&path)),
            );
        }
        if metadata.len() > MAX_SETTINGS_BYTES {
            return Err(
                FerroError::new(ErrorCode::Parse, "Settings file is larger than 16 KiB")
                    .with_path(display_path(&path)),
            );
        }
        let bytes = fs::read(&path).map_err(|error| {
            io_error(
                "Failed to read the settings file",
                display_path(&path),
                &error,
            )
        })?;
        if bytes.len() as u64 > MAX_SETTINGS_BYTES {
            return Err(
                FerroError::new(ErrorCode::Parse, "Settings file is larger than 16 KiB")
                    .with_path(display_path(&path)),
            );
        }
        let settings: AppSettings = serde_json::from_slice(&bytes).map_err(|error| {
            FerroError::new(ErrorCode::Parse, "Settings file is not valid JSON")
                .with_detail(format!("line {}, column {}", error.line(), error.column()))
                .with_path(display_path(&path))
        })?;
        settings.validate()?;
        Ok(settings)
    }

    /// Validate and atomically write settings.
    pub fn save(&self, settings: &AppSettings) -> FerroResult<AppSettings> {
        settings.validate()?;
        let bytes = atomic::serialize_canonical(settings)?;
        if bytes.len() as u64 > MAX_SETTINGS_BYTES {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "Settings are larger than 16 KiB",
            ));
        }
        let path = self.path();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| {
                io_error(
                    "Failed to create the app config folder",
                    display_path(parent),
                    &error,
                )
            })?;
        }
        atomic::write_atomic(&path, &bytes, WriteMode::Replace)
            .map_err(|error| io_error("Failed to save settings", display_path(&path), &error))?;
        Ok(settings.clone())
    }
}

/// Resolve the app-config directory into a settings store.
pub fn store_for(config_dir: &Path) -> SettingsStore {
    SettingsStore::new(config_dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::settings::{ALLOWED_THEMES, DEFAULT_THEME};

    #[test]
    fn missing_file_returns_defaults() {
        let dir = tempfile::tempdir().expect("temp");
        let store = SettingsStore::new(dir.path());
        assert_eq!(store.load().expect("load"), AppSettings::default());
        assert_eq!(AppSettings::default().theme, DEFAULT_THEME);
    }

    #[test]
    fn legacy_file_without_theme_defaults_to_ferro_dark() {
        let dir = tempfile::tempdir().expect("temp");
        let store = SettingsStore::new(dir.path());
        fs::write(store.path(), r#"{"mockPort":9000}"#).expect("write");
        let loaded = store.load().expect("load");
        assert_eq!(loaded.mock_port, 9000);
        assert_eq!(loaded.theme, DEFAULT_THEME);
    }

    #[test]
    fn every_allowed_theme_round_trips() {
        let dir = tempfile::tempdir().expect("temp");
        let store = SettingsStore::new(dir.path());
        for theme in ALLOWED_THEMES {
            let settings = AppSettings {
                theme: theme.to_owned(),
                ..AppSettings::default()
            };
            store.save(&settings).expect("save");
            let raw = fs::read_to_string(store.path()).expect("read");
            assert!(
                raw.contains(&format!("\"theme\": \"{theme}\"")),
                "missing theme in settings file: {raw}"
            );
            let loaded = store.load().expect("load");
            assert_eq!(loaded.theme, theme);
        }
    }

    #[test]
    fn unknown_theme_is_rejected_on_save_and_load() {
        let dir = tempfile::tempdir().expect("temp");
        let store = SettingsStore::new(dir.path());
        let settings = AppSettings {
            theme: "solarized".to_owned(),
            ..AppSettings::default()
        };
        let error = store.save(&settings).expect_err("invalid theme");
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert!(error.message.contains("Theme must be one of"));
        assert!(error.message.contains(DEFAULT_THEME));

        fs::write(store.path(), r#"{"theme":"solarized"}"#).expect("write");
        let error = store.load().expect_err("invalid theme on load");
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert!(error.message.contains("Theme must be one of"));
    }

    #[test]
    fn save_round_trips_unknown_fields_and_canonical_bytes() {
        let dir = tempfile::tempdir().expect("temp");
        let store = SettingsStore::new(dir.path());
        let mut extra = serde_json::Map::new();
        extra.insert("future".to_owned(), serde_json::json!("kept"));
        let settings = AppSettings {
            mock_port: 9000,
            extra,
            ..AppSettings::default()
        };
        store.save(&settings).expect("save");
        let bytes = fs::read(store.path()).expect("read");
        assert!(bytes.ends_with(b"\n"));
        assert!(!bytes.windows(2).any(|pair| pair == b"\r\n"));
        let loaded = store.load().expect("load");
        assert_eq!(loaded.mock_port, 9000);
        assert_eq!(loaded.extra.get("future"), Some(&serde_json::json!("kept")));
    }

    #[test]
    fn invalid_values_are_rejected() {
        let dir = tempfile::tempdir().expect("temp");
        let store = SettingsStore::new(dir.path());
        let settings = AppSettings {
            mock_host: "example.com".to_owned(),
            ..AppSettings::default()
        };
        let error = store.save(&settings).expect_err("invalid host");
        assert_eq!(error.code, ErrorCode::InvalidInput);
    }

    #[test]
    fn malformed_file_reports_a_parse_error_with_path() {
        let dir = tempfile::tempdir().expect("temp");
        let store = SettingsStore::new(dir.path());
        fs::write(store.path(), r#"{"mockPort":"super-secret-port-value"}"#).expect("write");
        let error = store.load().expect_err("parse");
        assert_eq!(error.code, ErrorCode::Parse);
        assert!(error.path.is_some());
        let detail = error.detail.unwrap_or_default();
        assert!(
            detail.starts_with("line ") && detail.contains(", column "),
            "detail: {detail}"
        );
        assert!(!detail.contains("super-secret-port-value"));
    }
}
