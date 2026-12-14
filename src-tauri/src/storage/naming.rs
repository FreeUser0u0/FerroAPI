//! File naming rules for workspace entries.
//!
//! A display name becomes either a folder name or a request file name. The rules
//! are validated on every OS so a workspace behaves the same everywhere.

use crate::error::{ErrorCode, FerroError, FerroResult};

/// Suffix shared by every request file.
pub const REQUEST_SUFFIX: &str = ".ferro.json";
/// Longest allowed display name, in characters.
pub const MAX_DISPLAY_NAME_CHARS: usize = 120;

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
        is_request_file_name, is_reserved_device_name, request_display_name, sanitize_display_name,
        validate_display_name,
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
}
