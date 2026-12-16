//! Shared naming helpers for imported entries.

use std::collections::HashSet;

use crate::storage::{MAX_DISPLAY_NAME_CHARS, sanitize_display_name};

/// Turn a source label into a valid workspace display name.
pub fn clean_display_name(raw: &str, fallback: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    for character in raw.chars() {
        if character.is_control()
            || matches!(
                character,
                '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
            )
        {
            cleaned.push(' ');
        } else {
            cleaned.push(character);
        }
    }
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed: String = collapsed
        .chars()
        .take(MAX_DISPLAY_NAME_CHARS)
        .collect::<String>()
        .trim_end_matches([' ', '.'])
        .to_owned();
    let candidate = if trimmed.is_empty() {
        fallback.to_owned()
    } else {
        trimmed
    };
    sanitize_display_name(&candidate)
        .or_else(|_| sanitize_display_name(fallback))
        .unwrap_or_else(|_| "Imported".to_owned())
}

/// De-duplicates display names inside one folder, case-insensitively.
#[derive(Default)]
pub struct NameRegistry {
    used: HashSet<(String, String)>,
}

impl NameRegistry {
    pub fn unique(&mut self, folder: &str, name: &str) -> String {
        let key = name.to_lowercase();
        if self.used.insert((folder.to_lowercase(), key)) {
            return name.to_owned();
        }
        for index in 2..=9999_u32 {
            let candidate = format!("{name} ({index})");
            let key = candidate.to_lowercase();
            if self.used.insert((folder.to_lowercase(), key)) {
                return candidate;
            }
        }
        name.to_owned()
    }
}

/// A safe template variable name for path and auth placeholders.
pub fn template_name(raw: &str) -> String {
    let mut name = String::with_capacity(raw.len());
    for character in raw.chars() {
        if character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | '.') {
            name.push(character);
        } else if character.is_ascii_whitespace() {
            name.push('_');
        }
    }
    let trimmed = name.trim_matches('_');
    if trimmed.is_empty() {
        "value".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Normalize a source file path into a workspace-relative path when possible.
pub fn safe_relative_file(raw: &str) -> Option<String> {
    let normalized = raw.trim().replace('\\', "/");
    if normalized.is_empty()
        || normalized.starts_with('/')
        || normalized.contains(':')
        || normalized.split('/').any(|segment| {
            segment.is_empty() || segment == "." || segment == ".." || segment.starts_with('.')
        })
    {
        return None;
    }
    Some(normalized)
}

#[cfg(test)]
mod tests {
    use super::{NameRegistry, clean_display_name, safe_relative_file, template_name};

    #[test]
    fn cleans_forbidden_characters_and_falls_back() {
        assert_eq!(clean_display_name("Users: list?", "Request"), "Users list");
        assert_eq!(clean_display_name("   ", "Request"), "Request");
    }

    #[test]
    fn deduplicates_names_per_folder() {
        let mut names = NameRegistry::default();
        assert_eq!(names.unique("api", "Users"), "Users");
        assert_eq!(names.unique("api", "users"), "users (2)");
        assert_eq!(names.unique("other", "Users"), "Users");
    }

    #[test]
    fn template_names_are_ascii_safe() {
        assert_eq!(template_name("user id"), "user_id");
        assert_eq!(template_name("!!!"), "value");
    }

    #[test]
    fn rejects_unsafe_relative_paths() {
        assert_eq!(
            safe_relative_file("data/logo.png").as_deref(),
            Some("data/logo.png")
        );
        assert!(safe_relative_file("C:/secret.txt").is_none());
        assert!(safe_relative_file("../up.txt").is_none());
        assert!(safe_relative_file("/absolute.txt").is_none());
    }
}
