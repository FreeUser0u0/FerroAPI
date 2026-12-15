//! File naming rules for workspace entries.
//!
//! A display name becomes either a folder name or a request file name. The rules
//! are validated on every OS so a workspace behaves the same everywhere.

use crate::error::{ErrorCode, FerroError, FerroResult};

/// Suffix shared by every request file.
pub const REQUEST_SUFFIX: &str = ".ferro.json";
/// Suffix shared by every environment file.
pub const ENVIRONMENT_SUFFIX: &str = ".json";
/// Suffix shared by every mock route file.
pub const MOCK_SUFFIX: &str = ".ferro-mock.json";
/// Optional suffix accepted on mock display names.
pub const MOCK_STEM_SUFFIX: &str = ".ferro-mock";
/// Suffix shared by every environment secrets file.
pub const ENVIRONMENT_SECRETS_SUFFIX: &str = ".secrets";
/// Longest allowed display name, in characters.
pub const MAX_DISPLAY_NAME_CHARS: usize = 120;
/// Longest allowed environment display name, in characters.
pub const MAX_ENVIRONMENT_NAME_CHARS: usize = MAX_DISPLAY_NAME_CHARS;

const RESERVED_DEVICE_NAMES: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Strip a trailing `.ferro.json` suffix, ignoring ASCII case.
pub fn strip_request_suffix(name: &str) -> Option<&str> {
    if name.len() <= REQUEST_SUFFIX.len() {
        return None;
    }
    let stem_len = name.len() - REQUEST_SUFFIX.len();
    let suffix = name.get(stem_len..)?;
    if suffix.eq_ignore_ascii_case(REQUEST_SUFFIX) {
        name.get(..stem_len)
    } else {
        None
    }
}

/// Whether a file name is a FerroAPI request file.
pub fn is_request_file_name(name: &str) -> bool {
    strip_request_suffix(name).is_some()
}

/// Display name of a request file, or the original name when it is not one.
pub fn request_display_name(file_name: &str) -> String {
    strip_request_suffix(file_name)
        .unwrap_or(file_name)
        .to_owned()
}

/// Strip a trailing `.json` suffix, ignoring ASCII case.
pub fn strip_json_suffix(name: &str) -> Option<&str> {
    if name.len() <= ENVIRONMENT_SUFFIX.len() {
        return None;
    }
    let stem_len = name.len() - ENVIRONMENT_SUFFIX.len();
    let suffix = name.get(stem_len..)?;
    if suffix.eq_ignore_ascii_case(ENVIRONMENT_SUFFIX) {
        name.get(..stem_len)
    } else {
        None
    }
}

fn ends_with_secrets_suffix(name: &str) -> bool {
    name.len() >= ENVIRONMENT_SECRETS_SUFFIX.len()
        && name
            .get(name.len() - ENVIRONMENT_SECRETS_SUFFIX.len()..)
            .is_some_and(|suffix| suffix.eq_ignore_ascii_case(ENVIRONMENT_SECRETS_SUFFIX))
}

/// Validate an environment display name against the contract rules.
///
/// Environment names follow the workspace display-name rules and additionally
/// may not end in `.secrets`, so a public file can never be mistaken for a
/// secrets file.
pub fn validate_environment_name(name: &str) -> FerroResult<()> {
    validate_display_name(name)?;
    let stem = strip_json_suffix(name).unwrap_or(name);
    if ends_with_secrets_suffix(name) || ends_with_secrets_suffix(stem) {
        return Err(invalid_name(
            "Environment names cannot end with the .secrets suffix",
        ));
    }
    Ok(())
}

/// Trim surrounding whitespace, drop one `.json` suffix, then validate.
pub fn sanitize_environment_name(input: &str) -> FerroResult<String> {
    let trimmed = input.trim();
    let name = strip_json_suffix(trimmed).unwrap_or(trimmed).trim();
    validate_environment_name(name)?;
    Ok(name.to_owned())
}

/// Strip one `.ferro-mock.json` or `.ferro-mock` suffix, ignoring ASCII case.
pub fn strip_mock_suffix(name: &str) -> Option<&str> {
    if name.len() > MOCK_SUFFIX.len() {
        let stem_len = name.len() - MOCK_SUFFIX.len();
        if let Some(suffix) = name.get(stem_len..)
            && suffix.eq_ignore_ascii_case(MOCK_SUFFIX)
        {
            return name.get(..stem_len);
        }
    }
    if name.len() > MOCK_STEM_SUFFIX.len() {
        let stem_len = name.len() - MOCK_STEM_SUFFIX.len();
        if let Some(suffix) = name.get(stem_len..)
            && suffix.eq_ignore_ascii_case(MOCK_STEM_SUFFIX)
        {
            return name.get(..stem_len);
        }
    }
    None
}

/// Validate a mock display name against the workspace rules.
pub fn validate_mock_name(name: &str) -> FerroResult<()> {
    validate_display_name(name)?;
    if name
        .to_ascii_lowercase()
        .ends_with(ENVIRONMENT_SECRETS_SUFFIX)
    {
        return Err(invalid_name(
            "Mock names cannot end with the .secrets suffix",
        ));
    }
    Ok(())
}

/// Trim surrounding whitespace, drop one mock suffix, then validate.
pub fn sanitize_mock_name(input: &str) -> FerroResult<String> {
    let trimmed = input.trim();
    let name = strip_mock_suffix(trimmed).unwrap_or(trimmed).trim();
    validate_mock_name(name)?;
    Ok(name.to_owned())
}

/// Display name of a mock file, or `None` when the file must be ignored.
pub fn mock_name_from_file_name(file_name: &str) -> Option<String> {
    if file_name.starts_with('.') {
        return None;
    }
    let stem = strip_mock_suffix(file_name)?;
    if stem.is_empty() {
        return None;
    }
    validate_mock_name(stem).ok()?;
    Some(stem.to_owned())
}

/// Canonical mock file name for a validated display name.
pub fn mock_file_name(name: &str) -> String {
    format!("{name}{MOCK_SUFFIX}")
}

/// Display name of a public environment file, or `None` when the file must be
/// ignored by the environment list.
///
/// Hidden files, temporary files, secrets files and names that do not follow
/// the naming rules are ignored.
pub fn environment_name_from_file_name(file_name: &str) -> Option<String> {
    if file_name.starts_with('.') {
        return None;
    }
    let stem = strip_json_suffix(file_name)?;
    if stem.is_empty() || ends_with_secrets_suffix(stem) {
        return None;
    }
    validate_environment_name(stem).ok()?;
    Some(stem.to_owned())
}

/// Whether a name is a Windows reserved device name, with or without extension.
pub(crate) fn is_reserved_device_name(name: &str) -> bool {
    let stem = name
        .split_once('.')
        .map_or(name, |(stem, _)| stem)
        .trim_end_matches(' ');
    RESERVED_DEVICE_NAMES
        .iter()
        .any(|reserved| stem.eq_ignore_ascii_case(reserved))
}

fn is_allowed_display_char(value: char) -> bool {
    value.is_alphanumeric()
        || matches!(
            value,
            ' ' | '-' | '_' | '.' | '(' | ')' | '+' | '@' | '#' | '&' | '!' | ',' | '\''
        )
}

fn invalid_name(message: &str) -> FerroError {
    FerroError::new(ErrorCode::InvalidInput, message)
}

/// Validate a display name against the workspace naming rules.
pub fn validate_display_name(name: &str) -> FerroResult<()> {
    let length = name.chars().count();
    if length == 0 {
        return Err(invalid_name("Name is required"));
    }
    if length > MAX_DISPLAY_NAME_CHARS {
        return Err(invalid_name("Name is longer than 120 characters"));
    }
    if name.starts_with('.') {
        return Err(invalid_name("Name cannot start with a dot"));
    }
    if name.ends_with(' ') || name.ends_with('.') {
        return Err(invalid_name("Name cannot end with a space or a dot"));
    }
    if !name.chars().all(is_allowed_display_char) {
        return Err(invalid_name(
            "Name contains a character that is not allowed",
        ));
    }
    if is_reserved_device_name(name) {
        return Err(invalid_name("Name is reserved by the operating system"));
    }
    Ok(())
}

/// Trim surrounding whitespace, drop one request suffix, then validate.
pub fn sanitize_display_name(input: &str) -> FerroResult<String> {
    let trimmed = input.trim();
    let name = strip_request_suffix(trimmed).unwrap_or(trimmed).trim();
    validate_display_name(name)?;
    Ok(name.to_owned())
}

#[cfg(test)]
mod tests {
    use super::{
        environment_name_from_file_name, is_request_file_name, is_reserved_device_name,
        request_display_name, sanitize_display_name, sanitize_environment_name,
        validate_display_name, validate_environment_name,
    };

    #[test]
    fn request_suffix_is_case_insensitive_and_stripped_once() {
        assert!(is_request_file_name("users.ferro.json"));
        assert!(is_request_file_name("users.FERRO.JSON"));
        assert!(!is_request_file_name(".ferro.json"));
        assert!(!is_request_file_name("users.json"));
        assert_eq!(request_display_name("users.ferro.json"), "users".to_owned());
        assert_eq!(request_display_name("users.FERRO.JSON"), "users".to_owned());
        assert_eq!(
            sanitize_display_name("  users.ferro.json  ").expect("valid name"),
            "users".to_owned()
        );
        assert_eq!(
            sanitize_display_name("users.ferro.json.ferro.json").expect("valid name"),
            "users.ferro.json".to_owned()
        );
    }

    #[test]
    fn reserved_device_names_are_detected_case_insensitively() {
        for name in ["CON", "con", "Nul.txt", "COM1", "lpt9"] {
            assert!(is_reserved_device_name(name), "{name} must be reserved");
        }
        for name in ["CONSOLE", "COM10", "LPT0", "file.con"] {
            assert!(
                !is_reserved_device_name(name),
                "{name} must not be reserved"
            );
        }
    }

    #[test]
    fn display_names_follow_the_contract() {
        for name in ["Users", "user list", "get-user_1.2", "درخواست", "a (b) + c"] {
            validate_display_name(name).expect("name must be valid");
        }
        for name in ["", ".hidden", "CON", "name.", "name ", "a/b", "a:b", "a<b"] {
            validate_display_name(name).expect_err("name must be rejected");
        }
        let too_long = "x".repeat(121);
        validate_display_name(&too_long).expect_err("name must be too long");
    }

    #[test]
    fn environment_names_strip_one_json_suffix() {
        assert_eq!(
            sanitize_environment_name("  dev.json  ").expect("valid"),
            "dev".to_owned()
        );
        assert_eq!(
            sanitize_environment_name("dev.JSON").expect("case-insensitive suffix"),
            "dev".to_owned()
        );
        assert_eq!(
            sanitize_environment_name("dev.json.json").expect("one suffix"),
            "dev.json".to_owned()
        );
        assert_eq!(
            sanitize_environment_name("  staging  ").expect("plain name"),
            "staging".to_owned()
        );
    }

    #[test]
    fn environment_names_reject_secrets_and_invalid_names() {
        for name in [
            "",
            ".hidden",
            "CON",
            "name.",
            "name ",
            "a/b",
            "a:b",
            "a<b",
            "dev.secrets",
            "dev.secrets.json",
            "DEV.SECRETS.JSON",
        ] {
            validate_environment_name(name).expect_err("name must be rejected");
        }
        let too_long = "x".repeat(121);
        validate_environment_name(&too_long).expect_err("name must be too long");
        validate_environment_name(&"x".repeat(120)).expect("120 characters are allowed");
    }

    #[test]
    fn environment_file_names_ignore_hidden_temporary_and_secret_files() {
        assert_eq!(
            environment_name_from_file_name("Staging.json"),
            Some("Staging".to_owned())
        );
        assert_eq!(
            environment_name_from_file_name("Staging.JSON"),
            Some("Staging".to_owned())
        );
        for file_name in [
            ".hidden.json",
            ".tmpA1b2.json",
            "notes.txt",
            "Staging.secrets.json",
            "Staging.SECRETS.JSON",
            ".json",
            "CON.json",
            "bad name?.json",
        ] {
            assert_eq!(
                environment_name_from_file_name(file_name),
                None,
                "file: {file_name}"
            );
        }
    }
}
