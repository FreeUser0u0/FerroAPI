//! Environment selection and `--var` overrides for headless runs.

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::storage::EnvironmentStore;
use crate::template::{VariableValue, VariableValues, is_valid_variable_name};

/// One `KEY=VALUE` variable override.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VariableOverride {
    pub key: String,
    pub value: String,
}

/// Environment selection plus overrides, ready for template resolution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedEnvironment {
    /// Canonical environment name, or `None` when no environment is selected.
    pub name: Option<String>,
    /// Effective values after overrides.
    pub values: VariableValues,
    /// Non-empty values marked secret, used for redaction.
    pub secret_values: Vec<String>,
}

/// Parse `KEY=VALUE` arguments. The first `=` separates key and value.
pub fn parse_variable_overrides(raw: &[String]) -> FerroResult<Vec<VariableOverride>> {
    let mut overrides = Vec::with_capacity(raw.len());
    for entry in raw {
        let Some((key, value)) = entry.split_once('=') else {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "Variable overrides must use KEY=VALUE format",
            ));
        };
        if !is_valid_variable_name(key) {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "Variable override names must match the template variable grammar",
            )
            .with_detail(key.to_owned()));
        }
        overrides.push(VariableOverride {
            key: key.to_owned(),
            value: value.to_owned(),
        });
    }
    Ok(overrides)
}

/// Explicit environment, else the tracked default when it exists, else none.
///
/// The desktop remembered active environment is never consulted. Overrides
/// apply in order, so the last value for a key wins. Overriding an existing
/// secret keeps it secret; a new override is public.
pub(crate) fn resolve_environment(
    store: &EnvironmentStore,
    default_environment: Option<&str>,
    explicit: Option<&str>,
    overrides: &[VariableOverride],
) -> FerroResult<ResolvedEnvironment> {
    let (name, mut values) = if let Some(name) = explicit {
        let (canonical, values) = store.merged_enabled_values(name)?;
        (Some(canonical), values)
    } else if let Some(default) = default_environment {
        match find_environment(store, default)? {
            Some(canonical) => {
                let (canonical, values) = store.merged_enabled_values(&canonical)?;
                (Some(canonical), values)
            }
            None => (None, VariableValues::new()),
        }
    } else {
        (None, VariableValues::new())
    };

    for item in overrides {
        let secret = values
            .get(&item.key)
            .is_some_and(|existing| existing.secret);
        values.insert(
            item.key.clone(),
            VariableValue {
                value: item.value.clone(),
                secret,
            },
        );
    }

    let mut secret_values = Vec::new();
    for value in values.values() {
        if value.secret && !value.value.is_empty() {
            secret_values.push(value.value.clone());
        }
    }

    Ok(ResolvedEnvironment {
        name,
        values,
        secret_values,
    })
}

fn find_environment(store: &EnvironmentStore, candidate: &str) -> FerroResult<Option<String>> {
    let candidate = candidate.to_lowercase();
    let environments = store.list()?;
    Ok(environments
        .into_iter()
        .find(|environment| environment.name.to_lowercase() == candidate)
        .map(|environment| environment.name))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::environment::EnvironmentValue;

    fn value(key: &str, value: &str, enabled: bool) -> EnvironmentValue {
        EnvironmentValue {
            key: key.to_owned(),
            value: value.to_owned(),
            enabled,
        }
    }

    fn save_environment(
        store: &EnvironmentStore,
        name: &str,
        public: &[EnvironmentValue],
        secrets: &[EnvironmentValue],
    ) {
        store.create(name).expect("create environment");
        let loaded = store.load(name).expect("load environment");
        store
            .save(name, public, secrets, &loaded.hash, None, false)
            .expect("save environment");
    }

    #[test]
    fn parses_overrides_with_first_equals_and_allows_empty_value() {
        let parsed = parse_variable_overrides(&[
            "baseUrl=https://api.test".to_owned(),
            "token=a=b=c".to_owned(),
            "empty=".to_owned(),
        ])
        .expect("parse");
        assert_eq!(
            parsed,
            vec![
                VariableOverride {
                    key: "baseUrl".to_owned(),
                    value: "https://api.test".to_owned(),
                },
                VariableOverride {
                    key: "token".to_owned(),
                    value: "a=b=c".to_owned(),
                },
                VariableOverride {
                    key: "empty".to_owned(),
                    value: String::new(),
                },
            ]
        );
    }

    #[test]
    fn rejects_malformed_override_entries() {
        for entry in [
            "missing-equals",
            "=value",
            "1bad=value",
            "bad key=value",
            "a/b=value",
        ] {
            let error =
                parse_variable_overrides(&[entry.to_owned()]).expect_err("must reject override");
            assert_eq!(error.code, ErrorCode::InvalidInput, "entry: {entry}");
        }
    }

    #[test]
    fn explicit_environment_wins_over_the_tracked_default() {
        let directory = tempfile::tempdir().expect("workspace");
        let store = EnvironmentStore::new(directory.path()).expect("store");
        save_environment(
            &store,
            "default",
            &[value("baseUrl", "https://default.test", true)],
            &[value("token", "default-secret", true)],
        );
        save_environment(
            &store,
            "other",
            &[value("baseUrl", "https://other.test", true)],
            &[value("token", "other-secret", true)],
        );

        let resolved = resolve_environment(&store, Some("default"), Some("other"), &[])
            .expect("resolve explicit");
        assert_eq!(resolved.name.as_deref(), Some("other"));
        assert_eq!(
            resolved.values.get("baseUrl").map(|v| v.value.as_str()),
            Some("https://other.test")
        );
        assert_eq!(resolved.secret_values, vec!["other-secret".to_owned()]);

        let missing = resolve_environment(&store, Some("default"), Some("missing"), &[])
            .expect_err("missing");
        assert_eq!(missing.code, ErrorCode::NotFound);
    }

    #[test]
    fn default_environment_is_used_only_when_it_exists() {
        let directory = tempfile::tempdir().expect("workspace");
        let store = EnvironmentStore::new(directory.path()).expect("store");
        save_environment(
            &store,
            "dev",
            &[value("baseUrl", "https://dev.test", true)],
            &[value("token", "dev-secret", true)],
        );

        let resolved =
            resolve_environment(&store, Some("DEV"), None, &[]).expect("resolve default");
        assert_eq!(resolved.name.as_deref(), Some("dev"));
        assert_eq!(
            resolved.values.get("baseUrl").map(|v| v.value.as_str()),
            Some("https://dev.test")
        );
        assert_eq!(resolved.values.get("token").map(|v| v.secret), Some(true));
        assert_eq!(resolved.secret_values, vec!["dev-secret".to_owned()]);

        let missing_default =
            resolve_environment(&store, Some("nope"), None, &[]).expect("missing default");
        assert_eq!(missing_default.name, None);
        assert!(missing_default.values.is_empty());
        assert!(missing_default.secret_values.is_empty());

        let no_default = resolve_environment(&store, None, None, &[]).expect("no default");
        assert_eq!(no_default.name, None);
        assert!(no_default.values.is_empty());
    }

    #[test]
    fn overrides_apply_after_environment_and_preserve_secret_flags() {
        let directory = tempfile::tempdir().expect("workspace");
        let store = EnvironmentStore::new(directory.path()).expect("store");
        save_environment(
            &store,
            "dev",
            &[
                value("baseUrl", "https://env.test", true),
                value("plain", "from-env", true),
            ],
            &[value("token", "env-secret", true)],
        );

        let overrides = parse_variable_overrides(&[
            "baseUrl=https://first.test".to_owned(),
            "baseUrl=https://override.test".to_owned(),
            "token=override-secret".to_owned(),
            "plain=changed".to_owned(),
            "newVar=new-value".to_owned(),
        ])
        .expect("parse");

        let resolved = resolve_environment(&store, None, Some("dev"), &overrides).expect("resolve");
        assert_eq!(
            resolved.values.get("baseUrl").map(|v| v.value.as_str()),
            Some("https://override.test")
        );
        assert_eq!(
            resolved.values.get("baseUrl").map(|v| v.secret),
            Some(false)
        );
        let token = resolved.values.get("token").expect("token");
        assert_eq!(token.value, "override-secret");
        assert!(token.secret, "overriding a secret keeps it secret");
        assert_eq!(
            resolved.values.get("plain").map(|v| v.value.as_str()),
            Some("changed")
        );
        let new_var = resolved.values.get("newVar").expect("new var");
        assert_eq!(new_var.value, "new-value");
        assert!(!new_var.secret, "new overrides are public");
        assert!(
            resolved
                .secret_values
                .contains(&"override-secret".to_owned())
        );
        assert!(!resolved.secret_values.contains(&"env-secret".to_owned()));
        assert!(!resolved.secret_values.contains(&"new-value".to_owned()));
    }
}
