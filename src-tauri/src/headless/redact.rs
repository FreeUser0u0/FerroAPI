//! Secret redaction for headless reports.

use base64::Engine;
use base64::engine::general_purpose::STANDARD;

use crate::error::FerroError;
use crate::models::request::{AuthConfig, RequestFile};
use crate::models::response::ResponseHeader;
use crate::template::VariableValues;

use super::REDACTED;

/// Replaces secret values with `[REDACTED]` in one pass.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Redactor {
    secrets: Vec<String>,
}

impl Redactor {
    /// Build a redactor from secret values. Empty values are ignored.
    pub fn new<I, S>(values: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut secrets: Vec<String> = values
            .into_iter()
            .map(|value| value.as_ref().to_owned())
            .filter(|value| !value.is_empty())
            .collect();
        secrets.sort_by(|left, right| right.len().cmp(&left.len()).then_with(|| left.cmp(right)));
        secrets.dedup();
        Self { secrets }
    }

    /// True when there is nothing to redact.
    pub fn is_empty(&self) -> bool {
        self.secrets.is_empty()
    }

    /// Redact every secret occurrence in `text`.
    pub fn redact(&self, text: &str) -> String {
        self.redact_with_flag(text).0
    }

    /// Redact `text` and report whether anything changed.
    ///
    /// The scan is single pass: replacement text is never scanned again.
    pub fn redact_with_flag(&self, text: &str) -> (String, bool) {
        if self.secrets.is_empty() || text.is_empty() {
            return (text.to_owned(), false);
        }
        let mut output = String::with_capacity(text.len());
        let mut cursor = 0;
        let mut changed = false;
        while cursor < text.len() {
            let mut best: Option<(usize, usize)> = None;
            for needle in &self.secrets {
                let Some(offset) = text[cursor..].find(needle.as_str()) else {
                    continue;
                };
                let index = cursor + offset;
                let length = needle.len();
                let better = match best {
                    None => true,
                    Some((best_index, best_length)) => {
                        index < best_index || (index == best_index && length > best_length)
                    }
                };
                if better {
                    best = Some((index, length));
                }
            }
            let Some((index, length)) = best else {
                output.push_str(&text[cursor..]);
                break;
            };
            output.push_str(&text[cursor..index]);
            output.push_str(REDACTED);
            changed = true;
            cursor = index + length;
        }
        (output, changed)
    }

    /// Redact every secret byte sequence in a raw body, longest first in one pass.
    pub fn redact_bytes(&self, bytes: &[u8]) -> (Vec<u8>, bool) {
        if self.secrets.is_empty() || bytes.is_empty() {
            return (bytes.to_vec(), false);
        }
        let needles: Vec<&[u8]> = self.secrets.iter().map(String::as_bytes).collect();
        let mut output = Vec::with_capacity(bytes.len());
        let mut cursor = 0;
        let mut changed = false;
        while cursor < bytes.len() {
            let mut best: Option<(usize, usize)> = None;
            for needle in &needles {
                let Some(offset) = find_bytes(&bytes[cursor..], needle) else {
                    continue;
                };
                let index = cursor + offset;
                let length = needle.len();
                let better = match best {
                    None => true,
                    Some((best_index, best_length)) => {
                        index < best_index || (index == best_index && length > best_length)
                    }
                };
                if better {
                    best = Some((index, length));
                }
            }
            let Some((index, length)) = best else {
                output.extend_from_slice(&bytes[cursor..]);
                break;
            };
            output.extend_from_slice(&bytes[cursor..index]);
            output.extend_from_slice(REDACTED.as_bytes());
            changed = true;
            cursor = index + length;
        }
        (output, changed)
    }

    /// Redact exposed error fields while preserving the stable code.
    pub fn redact_error(&self, error: FerroError) -> FerroError {
        FerroError {
            code: error.code,
            message: self.redact(&error.message),
            detail: error.detail.as_deref().map(|text| self.redact(text)),
            path: error.path.as_deref().map(|text| self.redact(text)),
        }
    }
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// Build a redactor from environment secret values plus literal request credentials.
pub fn redactor_for(environment: &VariableValues, request: &RequestFile) -> Redactor {
    let mut secrets: Vec<String> = environment
        .values()
        .filter(|value| value.secret && !value.value.is_empty())
        .map(|value| value.value.clone())
        .collect();
    secrets.extend(request_credentials(request));
    Redactor::new(secrets)
}

/// True for response headers whose raw values must never cross IPC.
pub fn is_sensitive_response_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("set-cookie") || name.eq_ignore_ascii_case("set-cookie2")
}

/// Remove forbidden headers and redact the remaining names and values.
pub fn redact_response_headers(
    headers: Vec<ResponseHeader>,
    redactor: &Redactor,
) -> (Vec<ResponseHeader>, bool) {
    let mut changed = false;
    let mut output = Vec::with_capacity(headers.len());
    for header in headers {
        if is_sensitive_response_header(&header.name) {
            changed = true;
            continue;
        }
        let (name, name_changed) = redactor.redact_with_flag(&header.name);
        let (value, value_changed) = redactor.redact_with_flag(&header.value);
        changed |= name_changed || value_changed;
        output.push(ResponseHeader { name, value });
    }
    (output, changed)
}

/// Byte size of the reported headers: sum of name and value byte lengths.
pub fn reported_headers_bytes(headers: &[ResponseHeader]) -> u64 {
    headers.iter().fold(0_u64, |total, header| {
        let bytes = header.name.len().saturating_add(header.value.len());
        total.saturating_add(u64::try_from(bytes).unwrap_or(u64::MAX))
    })
}

/// Credential values sent by a resolved request (auth tab, explicit headers
/// and literal URL userinfo).
pub fn request_credentials(request: &RequestFile) -> Vec<String> {
    let mut values = Vec::new();
    match &request.auth {
        AuthConfig::None => {}
        AuthConfig::Bearer { token } => push_non_empty(&mut values, token),
        AuthConfig::Basic { username, password } => {
            push_non_empty(&mut values, password);
            if !username.is_empty() || !password.is_empty() {
                let raw = format!("{username}:{password}");
                push_non_empty(&mut values, &raw);
                push_non_empty(&mut values, &STANDARD.encode(&raw));
            }
        }
        AuthConfig::ApiKey { value, .. } => push_non_empty(&mut values, value),
    }
    for header in request
        .headers
        .iter()
        .filter(|header| header.enabled && header.key.eq_ignore_ascii_case("authorization"))
    {
        let trimmed = header.value.trim();
        if trimmed.is_empty() {
            continue;
        }
        values.push(trimmed.to_owned());
        if trimmed != header.value {
            values.push(header.value.clone());
        }
        if let Some((scheme, rest)) = trimmed.split_once(char::is_whitespace) {
            let rest = rest.trim();
            if rest.is_empty() {
                continue;
            }
            values.push(rest.to_owned());
            if scheme.eq_ignore_ascii_case("basic")
                && let Ok(decoded) = STANDARD.decode(rest)
                && let Ok(text) = String::from_utf8(decoded)
            {
                if let Some((_, password)) = text.split_once(':') {
                    push_non_empty(&mut values, password);
                }
                push_non_empty(&mut values, &text);
            }
        }
    }
    collect_url_credentials(&mut values, &request.url);
    values
}

fn push_non_empty(values: &mut Vec<String>, value: &str) {
    if !value.is_empty() {
        values.push(value.to_owned());
    }
}

/// Collect literal URL userinfo: username, password, `username:password` and
/// the standard base64 of that pair.
///
/// Both the percent-encoded spelling kept by `url::Url` and the decoded
/// spelling reqwest uses for Basic auth are collected, so echoed Basic auth
/// headers are redacted too.
fn collect_url_credentials(values: &mut Vec<String>, raw_url: &str) {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return;
    }
    if let Ok(url) = url::Url::parse(trimmed) {
        if url.has_authority() {
            collect_userinfo(values, url.username(), url.password());
        }
        return;
    }
    // Unparseable URLs such as unresolved templates are scanned directly.
    let Some(userinfo) = raw_authority_userinfo(trimmed) else {
        return;
    };
    match userinfo.split_once(':') {
        Some((username, password)) => collect_userinfo(values, username, Some(password)),
        None => collect_userinfo(values, userinfo, None),
    }
}

/// Extract `userinfo` from `scheme://userinfo@authority` without parsing.
fn raw_authority_userinfo(url: &str) -> Option<&str> {
    let authority_start = url.find("://")? + 3;
    let rest = &url[authority_start..];
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let separator = authority.rfind('@')?;
    Some(&authority[..separator])
}

fn collect_userinfo(values: &mut Vec<String>, username: &str, password: Option<&str>) {
    push_userinfo_forms(values, username, password);
    let decoded_username = percent_decode_lossy(username);
    let decoded_password = password.map(percent_decode_lossy);
    push_userinfo_forms(values, &decoded_username, decoded_password.as_deref());
}

fn push_userinfo_forms(values: &mut Vec<String>, username: &str, password: Option<&str>) {
    push_non_empty(values, username);
    if let Some(password) = password {
        push_non_empty(values, password);
    }
    if username.is_empty() && password.is_none_or(str::is_empty) {
        return;
    }
    // reqwest sends `username:` when the password is absent and `:password`
    // when the username is empty.
    let pair = match password {
        Some(password) => format!("{username}:{password}"),
        None => format!("{username}:"),
    };
    values.push(STANDARD.encode(&pair));
    push_non_empty(values, &pair);
}

fn percent_decode_lossy(input: &str) -> String {
    if !input.contains('%') {
        return input.to_owned();
    }
    let bytes = input.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let escaped = if bytes[index] == b'%' && index + 2 < bytes.len() {
            hex_value(bytes[index + 1]).zip(hex_value(bytes[index + 2]))
        } else {
            None
        };
        if let Some((high, low)) = escaped {
            decoded.push((high << 4) | low);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::request::{ApiKeyLocation, KeyValuePair};

    #[test]
    fn replaces_secrets_longest_first_and_skips_empty_values() {
        let redactor = Redactor::new(["abc", "abcdef", ""]);
        assert_eq!(
            redactor.redact("abcdef and abc and plain"),
            "[REDACTED] and [REDACTED] and plain"
        );
        assert!(!redactor.is_empty());
    }

    #[test]
    fn replacement_is_single_pass_and_not_rescanned() {
        let redactor = Redactor::new(["RED", "ACT"]);
        let (redacted, changed) = redactor.redact_with_flag("RED");
        assert_eq!(redacted, "[REDACTED]");
        assert!(changed);

        let (unchanged, changed) = redactor.redact_with_flag("clean");
        assert_eq!(unchanged, "clean");
        assert!(!changed);
    }

    #[test]
    fn empty_redactor_returns_input() {
        let redactor = Redactor::new(Vec::<String>::new());
        assert!(redactor.is_empty());
        assert_eq!(redactor.redact("secret"), "secret");
    }

    #[test]
    fn redacts_raw_bytes_longest_first_and_reports_changes() {
        let redactor = Redactor::new(["secret", "secret-long"]);
        let (redacted, changed) = redactor.redact_bytes(b"a secret-long b secret c");
        assert!(changed);
        assert_eq!(redacted, b"a [REDACTED] b [REDACTED] c");
        let (unchanged, changed) = redactor.redact_bytes(b"clean");
        assert!(!changed);
        assert_eq!(unchanged, b"clean");

        let mut binary = vec![0xFF, 0x00];
        binary.extend_from_slice(b"secret");
        let (redacted, changed) = redactor.redact_bytes(&binary);
        assert!(changed);
        assert_eq!(&redacted[..2], &[0xFF, 0x00]);
        assert_eq!(&redacted[2..], REDACTED.as_bytes());
    }

    #[test]
    fn response_headers_drop_cookies_and_redact_secrets() {
        let redactor = Redactor::new(["hidden-value"]);
        let headers = vec![
            ResponseHeader {
                name: "Set-Cookie".to_owned(),
                value: "sid=hidden-value".to_owned(),
            },
            ResponseHeader {
                name: "x-echo".to_owned(),
                value: "echo hidden-value".to_owned(),
            },
            ResponseHeader {
                name: "x-ok".to_owned(),
                value: "plain".to_owned(),
            },
        ];
        let (redacted, changed) = redact_response_headers(headers, &redactor);
        assert!(changed);
        assert_eq!(redacted.len(), 2);
        assert_eq!(redacted[0].name, "x-echo");
        assert_eq!(redacted[0].value, "echo [REDACTED]");
        assert_eq!(redacted[1].value, "plain");
    }

    #[test]
    fn environment_secret_values_and_request_credentials_build_a_redactor() {
        use crate::template::VariableValue;

        let mut environment = VariableValues::new();
        environment.insert(
            "secret".to_owned(),
            VariableValue {
                value: "env-secret".to_owned(),
                secret: true,
            },
        );
        environment.insert(
            "public".to_owned(),
            VariableValue {
                value: "public-value".to_owned(),
                secret: false,
            },
        );
        let request = RequestFile {
            url: "https://example.test".to_owned(),
            ..RequestFile::default()
        };
        let redactor = redactor_for(&environment, &request);
        assert_eq!(redactor.redact("env-secret"), REDACTED);
        assert_eq!(redactor.redact("public-value"), "public-value");
    }

    #[test]
    fn bearer_and_api_key_values_are_credentials() {
        let request = RequestFile {
            auth: AuthConfig::Bearer {
                token: "bearer-token".to_owned(),
            },
            ..RequestFile::default()
        };
        let credentials = request_credentials(&request);
        assert!(credentials.iter().any(|value| value == "bearer-token"));

        let request = RequestFile {
            auth: AuthConfig::ApiKey {
                key: "x-api-key".to_owned(),
                value: "api-value".to_owned(),
                location: ApiKeyLocation::Header,
            },
            ..RequestFile::default()
        };
        let credentials = request_credentials(&request);
        assert!(credentials.iter().any(|value| value == "api-value"));
    }

    #[test]
    fn basic_password_and_encoded_credentials_are_collected() {
        let request = RequestFile {
            auth: AuthConfig::Basic {
                username: "user".to_owned(),
                password: "pass".to_owned(),
            },
            ..RequestFile::default()
        };
        let credentials = request_credentials(&request);
        assert!(credentials.iter().any(|value| value == "pass"));
        assert!(credentials.iter().any(|value| value == "dXNlcjpwYXNz"));
        assert!(credentials.iter().any(|value| value == "user:pass"));
    }

    #[test]
    fn enabled_authorization_headers_contribute_credentials() {
        let request = RequestFile {
            headers: vec![
                KeyValuePair {
                    key: "Authorization".to_owned(),
                    value: "Bearer explicit-token".to_owned(),
                    enabled: true,
                },
                KeyValuePair {
                    key: "Authorization".to_owned(),
                    value: "Bearer ignored-token".to_owned(),
                    enabled: false,
                },
            ],
            ..RequestFile::default()
        };
        let credentials = request_credentials(&request);
        assert!(credentials.iter().any(|value| value == "explicit-token"));
        assert!(
            credentials
                .iter()
                .any(|value| value == "Bearer explicit-token")
        );
        assert!(
            !credentials
                .iter()
                .any(|value| value.contains("ignored-token"))
        );
    }

    #[test]
    fn url_userinfo_credentials_are_collected() {
        let request = RequestFile {
            url: "https://url-user:url-pass@example.test/path".to_owned(),
            ..RequestFile::default()
        };
        let credentials = request_credentials(&request);
        assert!(credentials.iter().any(|value| value == "url-user"));
        assert!(credentials.iter().any(|value| value == "url-pass"));
        assert!(credentials.iter().any(|value| value == "url-user:url-pass"));
        assert!(
            credentials
                .iter()
                .any(|value| value == &STANDARD.encode("url-user:url-pass"))
        );
    }

    #[test]
    fn percent_encoded_url_userinfo_collects_encoded_and_decoded_forms() {
        let request = RequestFile {
            url: "https://us%65r:pa%3Ass@example.test/path".to_owned(),
            ..RequestFile::default()
        };
        let credentials = request_credentials(&request);
        let expected = vec![
            "us%65r".to_owned(),
            "user".to_owned(),
            "pa%3Ass".to_owned(),
            "pa:ss".to_owned(),
            "us%65r:pa%3Ass".to_owned(),
            "user:pa:ss".to_owned(),
            STANDARD.encode("us%65r:pa%3Ass"),
            STANDARD.encode("user:pa:ss"),
        ];
        for value in &expected {
            assert!(
                credentials.iter().any(|credential| credential == value),
                "missing credential {value}"
            );
        }

        let redactor = Redactor::new(credentials);
        let redacted_url = redactor.redact("https://us%65r:pa%3Ass@example.test/path");
        assert_eq!(redacted_url, "https://[REDACTED]@example.test/path");
        assert_eq!(
            redactor.redact(&format!("Basic {}", STANDARD.encode("user:pa:ss"))),
            "Basic [REDACTED]"
        );
    }

    #[test]
    fn empty_url_userinfo_parts_are_handled() {
        let password_only = RequestFile {
            url: "https://:url-pass@example.test/".to_owned(),
            ..RequestFile::default()
        };
        let credentials = request_credentials(&password_only);
        assert!(credentials.iter().any(|value| value == "url-pass"));
        assert!(credentials.iter().any(|value| value == ":url-pass"));
        assert!(
            credentials
                .iter()
                .any(|value| value == &STANDARD.encode(":url-pass"))
        );
        assert!(credentials.iter().all(|value| !value.is_empty()));

        let user_only = RequestFile {
            url: "https://url-user@example.test/".to_owned(),
            ..RequestFile::default()
        };
        let credentials = request_credentials(&user_only);
        assert!(credentials.iter().any(|value| value == "url-user"));
        assert!(credentials.iter().any(|value| value == "url-user:"));
        assert!(
            credentials
                .iter()
                .any(|value| value == &STANDARD.encode("url-user:"))
        );
        assert!(credentials.iter().all(|value| !value.is_empty()));

        for url in ["https://@example.test/", "https://:@example.test/"] {
            let request = RequestFile {
                url: url.to_owned(),
                ..RequestFile::default()
            };
            assert!(
                request_credentials(&request).is_empty(),
                "empty userinfo must not add credentials for {url}"
            );
        }
    }

    #[test]
    fn unparseable_url_userinfo_is_collected_from_the_raw_authority() {
        // An unresolved port template makes the URL unparseable, so only the
        // raw `scheme://userinfo@authority` scan can recover the credentials.
        let raw = "https://url-user:url-pass@{{host}}:{{port}}/echo?email=someone@example.test";
        assert!(url::Url::parse(raw).is_err());
        let request = RequestFile {
            url: raw.to_owned(),
            ..RequestFile::default()
        };
        let credentials = request_credentials(&request);
        assert!(credentials.iter().any(|value| value == "url-user"));
        assert!(credentials.iter().any(|value| value == "url-pass"));
        assert!(credentials.iter().any(|value| value == "url-user:url-pass"));
        assert!(
            credentials
                .iter()
                .any(|value| value == &STANDARD.encode("url-user:url-pass"))
        );
        assert!(
            credentials
                .iter()
                .all(|value| !value.contains("someone") && !value.contains("example.test"))
        );

        let no_userinfo = RequestFile {
            url: "https://{{host}}/echo@literal".to_owned(),
            ..RequestFile::default()
        };
        assert!(request_credentials(&no_userinfo).is_empty());

        let encoded = RequestFile {
            url: "https://us%65r:pa%3Ass@{{host}}:{{port}}/echo".to_owned(),
            ..RequestFile::default()
        };
        let credentials = request_credentials(&encoded);
        assert!(credentials.iter().any(|value| value == "us%65r"));
        assert!(credentials.iter().any(|value| value == "user"));
        assert!(credentials.iter().any(|value| value == "pa:ss"));
        assert!(
            credentials
                .iter()
                .any(|value| value == &STANDARD.encode("user:pa:ss"))
        );
    }
}
