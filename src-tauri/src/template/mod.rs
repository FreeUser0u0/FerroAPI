//! Single-pass `{{variable}}` template resolution.
//!
//! The grammar is ASCII: a name is 1–64 characters, starts with a letter or an
//! underscore, and continues with letters, digits, `_`, `.` or `-`. Tokens are
//! resolved once; inserted values are never scanned again.

use std::collections::{BTreeMap, HashSet};

use crate::models::environment::TemplateVariable;
use crate::models::request::{
    AuthConfig, KeyValuePair, MultipartField, MultipartFieldKind, RequestBody, RequestFile,
};

/// Mask used by the read-only template preview.
pub const SECRET_MASK: &str = "********";
/// Placeholder used by generated code snippets.
pub const SECRET_REDACTION: &str = "<REDACTED>";
/// Longest allowed variable name, in characters.
pub const MAX_VARIABLE_NAME_CHARS: usize = 64;

/// One resolved variable value and where it came from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VariableValue {
    pub value: String,
    pub secret: bool,
}

/// Environment values merged and keyed by variable name.
pub type VariableValues = BTreeMap<String, VariableValue>;

/// How secret values are rendered in the resolved copy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretHandling {
    /// Insert the real value; used for sending requests.
    Actual,
    /// Insert `********`; used by the template preview.
    Mask,
    /// Insert `<REDACTED>`; used by generated snippets.
    Redact,
}

impl SecretHandling {
    fn render(self, value: &VariableValue) -> String {
        if !value.secret {
            return value.value.clone();
        }
        match self {
            Self::Actual => value.value.clone(),
            Self::Mask => SECRET_MASK.to_owned(),
            Self::Redact => SECRET_REDACTION.to_owned(),
        }
    }
}

/// Result of resolving a request copy.
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedRequest {
    /// Resolved copy; the caller's request is never mutated.
    pub request: RequestFile,
    /// Variables that matched a value, deduplicated in first-appearance order.
    pub used: Vec<TemplateVariable>,
    /// Missing variable names, deduplicated in first-appearance order.
    pub missing: Vec<String>,
}

/// Whether a string is a valid variable name.
pub fn is_valid_variable_name(name: &str) -> bool {
    if name.is_empty() || !name.is_ascii() {
        return false;
    }
    let bytes = name.as_bytes();
    if bytes.len() > MAX_VARIABLE_NAME_CHARS {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'_' | b'.' | b'-'))
}

/// Resolve every supported field in a request.
pub fn resolve_request(
    request: &RequestFile,
    values: &VariableValues,
    secrets: SecretHandling,
) -> ResolvedRequest {
    let mut resolver = Resolver {
        values,
        secrets,
        used: Vec::new(),
        missing: Vec::new(),
        seen_used: HashSet::new(),
        seen_missing: HashSet::new(),
    };

    let mut resolved = request.clone();
    resolved.url = resolver.text(&request.url);
    resolved.params = resolver.pairs(&request.params);
    resolved.headers = resolver.pairs(&request.headers);
    resolved.auth = resolver.auth(&request.auth);
    resolved.body = resolver.body(&request.body);

    ResolvedRequest {
        request: resolved,
        used: resolver.used,
        missing: resolver.missing,
    }
}

struct Resolver<'a> {
    values: &'a VariableValues,
    secrets: SecretHandling,
    used: Vec<TemplateVariable>,
    missing: Vec<String>,
    seen_used: HashSet<String>,
    seen_missing: HashSet<String>,
}

impl Resolver<'_> {
    /// Replace valid tokens in one pass. Inserted values are not rescanned.
    fn text(&mut self, text: &str) -> String {
        let mut output = String::with_capacity(text.len());
        let mut cursor = 0;
        while let Some(open_offset) = text[cursor..].find("{{") {
            let open = cursor + open_offset;
            output.push_str(&text[cursor..open]);
            let Some(close_offset) = text[open + 2..].find("}}") else {
                output.push_str(&text[open..]);
                return output;
            };
            let close = open + 2 + close_offset;
            let token = &text[open..close + 2];
            let name = text[open + 2..close].trim();
            if !is_valid_variable_name(name) {
                output.push_str(token);
                cursor = close + 2;
                continue;
            }
            match self.values.get(name) {
                Some(value) => {
                    output.push_str(&self.secrets.render(value));
                    if self.seen_used.insert(name.to_owned()) {
                        self.used.push(TemplateVariable {
                            name: name.to_owned(),
                            secret: value.secret,
                        });
                    }
                }
                None => {
                    output.push_str(token);
                    if self.seen_missing.insert(name.to_owned()) {
                        self.missing.push(name.to_owned());
                    }
                }
            }
            cursor = close + 2;
        }
        output.push_str(&text[cursor..]);
        output
    }

    fn pairs(&mut self, pairs: &[KeyValuePair]) -> Vec<KeyValuePair> {
        pairs
            .iter()
            .map(|pair| KeyValuePair {
                key: self.text(&pair.key),
                value: self.text(&pair.value),
                enabled: pair.enabled,
            })
            .collect()
    }

    fn auth(&mut self, auth: &AuthConfig) -> AuthConfig {
        match auth {
            AuthConfig::None => AuthConfig::None,
            AuthConfig::Bearer { token } => AuthConfig::Bearer {
                token: self.text(token),
            },
            AuthConfig::Basic { username, password } => AuthConfig::Basic {
                username: self.text(username),
                password: self.text(password),
            },
            AuthConfig::ApiKey {
                key,
                value,
                location,
            } => AuthConfig::ApiKey {
                key: self.text(key),
                value: self.text(value),
                location: *location,
            },
        }
    }

    fn body(&mut self, body: &RequestBody) -> RequestBody {
        match body {
            RequestBody::None => RequestBody::None,
            RequestBody::Json { raw } => RequestBody::Json {
                raw: self.text(raw),
            },
            RequestBody::Text { raw } => RequestBody::Text {
                raw: self.text(raw),
            },
            RequestBody::Xml { raw } => RequestBody::Xml {
                raw: self.text(raw),
            },
            RequestBody::Graphql {
                query,
                variables,
                operation_name,
            } => RequestBody::Graphql {
                query: self.text(query),
                variables: self.text(variables),
                operation_name: self.text(operation_name),
            },
            RequestBody::FormUrlEncoded { fields } => RequestBody::FormUrlEncoded {
                fields: self.pairs(fields),
            },
            RequestBody::Multipart { fields } => RequestBody::Multipart {
                fields: fields
                    .iter()
                    .map(|field| {
                        if field.kind == MultipartFieldKind::Text {
                            MultipartField {
                                key: self.text(&field.key),
                                value: self.text(&field.value),
                                enabled: field.enabled,
                                kind: field.kind,
                                file_path: field.file_path.clone(),
                            }
                        } else {
                            field.clone()
                        }
                    })
                    .collect(),
            },
            RequestBody::Binary { file_path } => RequestBody::Binary {
                file_path: file_path.clone(),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn values(entries: &[(&str, &str, bool)]) -> VariableValues {
        entries
            .iter()
            .map(|(name, value, secret)| {
                (
                    (*name).to_owned(),
                    VariableValue {
                        value: (*value).to_owned(),
                        secret: *secret,
                    },
                )
            })
            .collect()
    }

    #[test]
    fn variable_names_follow_the_grammar() {
        for name in ["a", "_", "a.b", "a-b", "A_1", &"x".repeat(64)] {
            assert!(is_valid_variable_name(name), "{name} must be valid");
        }
        for name in ["", "1a", "a b", "a/b", "a$b", "درخواست", &"x".repeat(65)] {
            assert!(!is_valid_variable_name(name), "{name} must be invalid");
        }
    }

    #[test]
    fn resolution_is_single_pass_and_keeps_invalid_tokens() {
        let values = values(&[("name", "{{other}}", false), ("a", "A", false)]);
        let mut request = RequestFile {
            url: "https://example.test/{{ name }}/{{a}}/{{1bad}}/{{missing}}".to_owned(),
            ..RequestFile::default()
        };
        request.description = Some("{{name}}".to_owned());
        let resolved = resolve_request(&request, &values, SecretHandling::Actual);
        assert_eq!(
            resolved.request.url,
            "https://example.test/{{other}}/A/{{1bad}}/{{missing}}"
        );
        assert_eq!(resolved.request.description.as_deref(), Some("{{name}}"));
        assert_eq!(
            resolved.used,
            vec![
                TemplateVariable {
                    name: "name".to_owned(),
                    secret: false,
                },
                TemplateVariable {
                    name: "a".to_owned(),
                    secret: false,
                },
            ]
        );
        assert_eq!(resolved.missing, vec!["missing".to_owned()]);
    }

    #[test]
    fn graphql_fields_resolve_templates() {
        let values = values(&[
            ("field", "viewer", false),
            ("id", "42", false),
            ("token", "secret-token", true),
            ("operation", "GetViewer", false),
        ]);
        let request = RequestFile {
            body: RequestBody::Graphql {
                query: "query {{operation}}($token: String!) { {{field}}(id: {{id}}) { id } }"
                    .to_owned(),
                variables: "{\"token\":\"{{token}}\",\"id\":{{id}}}".to_owned(),
                operation_name: "{{operation}}".to_owned(),
            },
            ..RequestFile::default()
        };

        let resolved = resolve_request(&request, &values, SecretHandling::Mask);
        assert_eq!(
            resolved.request.body,
            RequestBody::Graphql {
                query: "query GetViewer($token: String!) { viewer(id: 42) { id } }".to_owned(),
                variables: "{\"token\":\"********\",\"id\":42}".to_owned(),
                operation_name: "GetViewer".to_owned(),
            }
        );
        assert!(resolved.missing.is_empty());
        assert_eq!(
            resolved.used,
            vec![
                TemplateVariable {
                    name: "operation".to_owned(),
                    secret: false,
                },
                TemplateVariable {
                    name: "field".to_owned(),
                    secret: false,
                },
                TemplateVariable {
                    name: "id".to_owned(),
                    secret: false,
                },
                TemplateVariable {
                    name: "token".to_owned(),
                    secret: true,
                },
            ]
        );

        let actual = resolve_request(&request, &values, SecretHandling::Actual);
        assert_eq!(
            actual.request.body,
            RequestBody::Graphql {
                query: "query GetViewer($token: String!) { viewer(id: 42) { id } }".to_owned(),
                variables: "{\"token\":\"secret-token\",\"id\":42}".to_owned(),
                operation_name: "GetViewer".to_owned(),
            }
        );
    }
}
