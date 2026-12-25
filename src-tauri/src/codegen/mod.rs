//! cURL, Python and JavaScript snippet generation.
//!
//! Snippets mirror the effective request the HTTP client sends: enabled query
//! params, auth headers or query keys, auto content types and encoded form
//! bodies. File bodies use workspace-relative paths, so file snippets note that
//! they must run from the workspace root.

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use url::form_urlencoded;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::environment::TemplateVariable;
use crate::models::request::{
    ApiKeyLocation, AuthConfig, HttpMethod, KeyValuePair, MultipartFieldKind, RequestBody,
    RequestFile,
};
use crate::models::snippet::SnippetLanguage;
use crate::template::{
    ResolvedRequest, SECRET_REDACTION, SecretHandling, VariableValues, resolve_request,
};

const DEFAULT_TIMEOUT_MS: u64 = 30_000;
const MAX_TIMEOUT_MS: u64 = 600_000;
const MIN_TIMEOUT_MS: u64 = 1;

/// Generated code together with the template variables it used.
#[derive(Debug, Clone, PartialEq)]
pub struct GeneratedSnippet {
    pub code: String,
    pub used: Vec<TemplateVariable>,
    pub missing: Vec<String>,
    /// True when at least one secret value or literal credential was redacted.
    pub redacted: bool,
}

/// Generate a snippet for one language.
pub fn generate(
    request: &RequestFile,
    language: SnippetLanguage,
    values: &VariableValues,
    redact: bool,
) -> FerroResult<GeneratedSnippet> {
    let secrets = if redact {
        SecretHandling::Redact
    } else {
        SecretHandling::Actual
    };
    let ResolvedRequest {
        request,
        used,
        missing,
    } = resolve_request(request, values, secrets);
    let template_redacted = redact && used.iter().any(|variable| variable.secret);
    let (effective, literal_redacted) = EffectiveRequest::build(&request, redact)?;
    let code = match language {
        SnippetLanguage::Curl => render_curl(&effective),
        SnippetLanguage::Python => render_python(&effective),
        SnippetLanguage::Javascript => render_javascript(&effective),
    };
    Ok(GeneratedSnippet {
        code,
        used,
        missing,
        redacted: template_redacted || literal_redacted,
    })
}

struct EffectiveRequest {
    method: HttpMethod,
    url: String,
    headers: Vec<(String, String)>,
    body: SnippetBody,
    timeout_seconds: String,
}

enum SnippetBody {
    None,
    Raw {
        text: String,
        content_type: &'static str,
    },
    Form(String),
    Multipart(Vec<SnippetPart>),
    File {
        path: String,
        mime: String,
    },
}

struct SnippetPart {
    key: String,
    value: SnippetPartValue,
}

enum SnippetPartValue {
    Text(String),
    File(String),
}

impl SnippetBody {
    fn content_type(&self) -> Option<&str> {
        match self {
            Self::Raw { content_type, .. } => Some(content_type),
            Self::Form(_) => Some("application/x-www-form-urlencoded"),
            Self::File { mime, .. } => Some(mime),
            Self::None | Self::Multipart(_) => None,
        }
    }

    fn has_file(&self) -> bool {
        match self {
            Self::File { .. } => true,
            Self::Multipart(parts) => parts
                .iter()
                .any(|part| matches!(part.value, SnippetPartValue::File(_))),
            _ => false,
        }
    }
}

impl EffectiveRequest {
    fn build(request: &RequestFile, redact: bool) -> FerroResult<(Self, bool)> {
        let explicit_authorization = has_enabled_authorization_header(&request.headers);
        let mut literal_redacted = false;
        let mut headers: Vec<(String, String)> = request
            .headers
            .iter()
            .filter(|header| header.enabled)
            .map(|header| {
                let value = if redact && header.key.eq_ignore_ascii_case("authorization") {
                    redact_authorization_header(&header.value)
                } else if redact && is_sensitive_key(&header.key) {
                    redact_value(&header.value, redact)
                } else {
                    header.value.clone()
                };
                if value != header.value {
                    literal_redacted = true;
                }
                (header.key.clone(), value)
            })
            .collect();

        let mut query: Vec<(String, String)> = request
            .params
            .iter()
            .filter(|param| param.enabled)
            .map(|param| {
                let value = if redact && is_sensitive_parameter_key(&param.key) {
                    redact_value(&param.value, redact)
                } else {
                    param.value.clone()
                };
                if value != param.value {
                    literal_redacted = true;
                }
                (param.key.clone(), value)
            })
            .collect();

        if !explicit_authorization {
            match &request.auth {
                AuthConfig::None => {}
                AuthConfig::Bearer { token } => {
                    let (token, changed) = redact_literal_value(token, redact);
                    literal_redacted |= changed;
                    headers.push(("Authorization".to_owned(), format!("Bearer {token}")));
                }
                AuthConfig::Basic { username, password } => {
                    let (password, changed) = redact_literal_value(password, redact);
                    literal_redacted |= changed;
                    headers.push((
                        "Authorization".to_owned(),
                        format!(
                            "Basic {}",
                            STANDARD.encode(format!("{username}:{password}"))
                        ),
                    ));
                }
                AuthConfig::ApiKey {
                    key,
                    value,
                    location: ApiKeyLocation::Header,
                } => {
                    let (value, changed) = redact_literal_value(value, redact);
                    literal_redacted |= changed;
                    headers.push((key.clone(), value));
                }
                AuthConfig::ApiKey {
                    key,
                    value,
                    location: ApiKeyLocation::Query,
                } => {
                    let (value, changed) = redact_literal_value(value, redact);
                    literal_redacted |= changed;
                    query.push((key.clone(), value));
                }
            }
        }

        let (url, url_changed) = redact_url(&request.url, redact);
        literal_redacted |= url_changed;
        let (body, body_changed) = effective_body(&request.body, redact)?;
        literal_redacted |= body_changed;
        let has_content_type = headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("content-type"));
        if !has_content_type && let Some(content_type) = body.content_type() {
            headers.push(("Content-Type".to_owned(), content_type.to_owned()));
        }

        Ok((
            Self {
                method: request.method,
                url: append_query(&url, &query),
                headers,
                body,
                timeout_seconds: format_seconds(request.settings.timeout_ms),
            },
            literal_redacted,
        ))
    }
}

fn effective_body(body: &RequestBody, redact: bool) -> FerroResult<(SnippetBody, bool)> {
    let mut redacted = false;
    let snippet = match body {
        RequestBody::None => SnippetBody::None,
        RequestBody::Json { raw } => {
            let (text, changed) = redact_json_body(raw, redact);
            redacted |= changed;
            SnippetBody::Raw {
                text,
                content_type: "application/json",
            }
        }
        RequestBody::Text { raw } => {
            let (text, changed) = redact_text_body(raw, redact);
            redacted |= changed;
            SnippetBody::Raw {
                text,
                content_type: "text/plain; charset=utf-8",
            }
        }
        RequestBody::Xml { raw } => {
            let (text, changed) = redact_xml_body(raw, redact);
            redacted |= changed;
            SnippetBody::Raw {
                text,
                content_type: "application/xml",
            }
        }
        RequestBody::Graphql {
            query,
            variables,
            operation_name,
        } => {
            let (query, query_changed) = redact_graphql_query(query, redact);
            redacted |= query_changed;
            let payload = crate::graphql::build_payload(&query, variables, operation_name)?;
            let (text, payload_changed) = redact_json_body(&payload, redact);
            redacted |= payload_changed;
            SnippetBody::Raw {
                text,
                content_type: "application/json",
            }
        }
        RequestBody::FormUrlEncoded { fields } => {
            let mut form = String::new();
            for field in fields.iter().filter(|field| field.enabled) {
                if !form.is_empty() {
                    form.push('&');
                }
                let (value, changed) = redact_parameter_value(&field.key, &field.value, redact);
                redacted |= changed;
                if changed {
                    let mut serializer = form_urlencoded::Serializer::new(String::new());
                    serializer.append_pair(&field.key, "");
                    let encoded_key = serializer.finish();
                    form.push_str(encoded_key.strip_suffix('=').unwrap_or(&encoded_key));
                    form.push('=');
                    form.push_str(&value);
                } else {
                    let mut serializer = form_urlencoded::Serializer::new(String::new());
                    serializer.append_pair(&field.key, &field.value);
                    form.push_str(&serializer.finish());
                }
            }
            SnippetBody::Form(form)
        }
        RequestBody::Multipart { fields } => {
            let mut parts = Vec::new();
            for field in fields.iter().filter(|field| field.enabled) {
                let value = match field.kind {
                    MultipartFieldKind::Text => {
                        let (value, changed) =
                            redact_parameter_value(&field.key, &field.value, redact);
                        redacted |= changed;
                        SnippetPartValue::Text(value)
                    }
                    MultipartFieldKind::File => SnippetPartValue::File(snippet_path(
                        field.file_path.as_deref().unwrap_or_default(),
                    )?),
                };
                parts.push(SnippetPart {
                    key: field.key.clone(),
                    value,
                });
            }
            SnippetBody::Multipart(parts)
        }
        RequestBody::Binary { file_path } => {
            let path = snippet_path(file_path)?;
            let mime = mime_guess::from_path(&path)
                .first_or_octet_stream()
                .to_string();
            SnippetBody::File { path, mime }
        }
    };
    Ok((snippet, redacted))
}

/// Redact credential-like `key=value` fields in a plain-text body.
fn redact_text_body(raw: &str, redact: bool) -> (String, bool) {
    if !redact {
        return (raw.to_owned(), false);
    }
    let trimmed = raw.trim_start();
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        let (json, changed) = redact_json_body(raw, true);
        if changed {
            return (json, true);
        }
    }
    let mut output = String::with_capacity(raw.len());
    let mut changed = false;
    for line in raw.split_inclusive('\n') {
        let (content, ending) = match line.strip_suffix("\r\n") {
            Some(content) => (content, "\r\n"),
            None => match line.strip_suffix('\n') {
                Some(content) => (content, "\n"),
                None => (line, ""),
            },
        };
        let mut parts = Vec::new();
        for part in content.split('&') {
            if let Some((key, value)) = part.split_once('=') {
                let (next, part_changed) = redact_parameter_value(key, value, true);
                if part_changed {
                    changed = true;
                    parts.push(format!("{key}={next}"));
                    continue;
                }
            } else if let Some((key, value)) = part.split_once(':')
                && is_sensitive_parameter_key(key.trim())
                && let Some(redacted_value) = replace_preserving_whitespace(value)
            {
                changed = true;
                parts.push(format!("{key}:{redacted_value}"));
                continue;
            }
            parts.push(part.to_owned());
        }
        output.push_str(&parts.join("&"));
        output.push_str(ending);
    }
    if !changed {
        return (raw.to_owned(), false);
    }
    (output, true)
}

fn replace_preserving_whitespace(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if !should_redact_literal(trimmed) {
        return None;
    }
    let leading = value.len() - value.trim_start().len();
    let trailing_start = value.trim_end().len();
    Some(format!(
        "{}{SECRET_REDACTION}{}",
        &value[..leading],
        &value[trailing_start..]
    ))
}

/// Redact the text content of credential-like XML elements.
fn redact_xml_body(raw: &str, redact: bool) -> (String, bool) {
    if !redact {
        return (raw.to_owned(), false);
    }
    let bytes = raw.as_bytes();
    let mut output = String::with_capacity(raw.len());
    let mut cursor = 0;
    let mut changed = false;
    while cursor < bytes.len() {
        let Some(relative) = raw[cursor..].find('<') else {
            output.push_str(&raw[cursor..]);
            break;
        };
        let tag_start = cursor + relative;
        output.push_str(&raw[cursor..tag_start]);
        if raw[tag_start..].starts_with("<!--") {
            let end = raw[tag_start + 4..]
                .find("-->")
                .map(|end| tag_start + 4 + end + 3)
                .unwrap_or(raw.len());
            output.push_str(&raw[tag_start..end]);
            cursor = end;
            continue;
        }
        if raw[tag_start..].starts_with("<![CDATA[") {
            let end = raw[tag_start + 9..]
                .find("]]>")
                .map(|end| tag_start + 9 + end + 3)
                .unwrap_or(raw.len());
            output.push_str(&raw[tag_start..end]);
            cursor = end;
            continue;
        }
        let Some(tag_end_relative) = raw[tag_start..].find('>') else {
            output.push_str(&raw[tag_start..]);
            break;
        };
        let tag_end = tag_start + tag_end_relative;
        let tag = &raw[tag_start + 1..tag_end];
        let closing = tag.trim_start().starts_with('/')
            || tag.trim_start().starts_with('?')
            || tag.trim_start().starts_with('!');
        let self_closing = tag.trim_end().ends_with('/');
        if closing || self_closing {
            output.push_str(&raw[tag_start..=tag_end]);
            cursor = tag_end + 1;
            continue;
        }
        let name_end = tag
            .find(|character: char| character.is_ascii_whitespace() || character == '/')
            .unwrap_or(tag.len());
        let name = &tag[..name_end];
        if name.is_empty() || !is_sensitive_key(name) {
            output.push_str(&raw[tag_start..=tag_end]);
            cursor = tag_end + 1;
            continue;
        }
        let close_marker = format!("</{name}>");
        let Some(close_relative) = raw[tag_end + 1..].find(&close_marker) else {
            output.push_str(&raw[tag_start..=tag_end]);
            cursor = tag_end + 1;
            continue;
        };
        let content_start = tag_end + 1;
        let content_end = content_start + close_relative;
        let content = &raw[content_start..content_end];
        if content.contains('<') || !should_redact_literal(content) {
            output.push_str(&raw[tag_start..content_end]);
            cursor = content_end;
            continue;
        }
        output.push_str(&raw[tag_start..content_start]);
        output.push_str(SECRET_REDACTION);
        changed = true;
        cursor = content_end;
    }
    if !changed {
        return (raw.to_owned(), false);
    }
    (output, true)
}

fn redact_parameter_value(key: &str, value: &str, redact: bool) -> (String, bool) {
    if !redact || !is_sensitive_parameter_key(key) {
        return (value.to_owned(), false);
    }
    let next = redact_value(value, redact);
    let changed = next != value;
    (next, changed)
}

fn is_sensitive_parameter_key(key: &str) -> bool {
    if is_sensitive_key(key) {
        return true;
    }
    if !key.contains('%') {
        return false;
    }
    let bytes = key.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && let (Some(high), Some(low)) =
                (hex_value(bytes[index + 1]), hex_value(bytes[index + 2]))
        {
            decoded.push(high * 16 + low);
            index += 3;
            continue;
        }
        decoded.push(bytes[index]);
        index += 1;
    }
    is_sensitive_key(&String::from_utf8_lossy(&decoded))
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Redact literal credential values in JSON bodies and GraphQL variables.
fn redact_json_body(raw: &str, redact: bool) -> (String, bool) {
    if !redact {
        return (raw.to_owned(), false);
    }
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(raw) else {
        return (raw.to_owned(), false);
    };
    let mut changed = false;
    redact_json_node(&mut value, &mut changed);
    if !changed {
        return (raw.to_owned(), false);
    }
    match serde_json::to_string(&value) {
        Ok(text) => (text, true),
        Err(_) => (raw.to_owned(), false),
    }
}

fn redact_json_node(node: &mut serde_json::Value, changed: &mut bool) {
    match node {
        serde_json::Value::Object(map) => {
            for (key, value) in map.iter_mut() {
                if is_sensitive_key(key) {
                    if json_contains_literal_secret(value) {
                        *value = serde_json::Value::String(SECRET_REDACTION.to_owned());
                        *changed = true;
                    }
                } else {
                    redact_json_node(value, changed);
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                redact_json_node(item, changed);
            }
        }
        _ => {}
    }
}

fn json_contains_literal_secret(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::String(text) => should_redact_literal(text),
        serde_json::Value::Number(_) => true,
        serde_json::Value::Array(items) => items.iter().any(json_contains_literal_secret),
        serde_json::Value::Object(map) => map.values().any(json_contains_literal_secret),
        serde_json::Value::Null | serde_json::Value::Bool(_) => false,
    }
}

/// Redact string literal arguments for credential-like field names in a GraphQL query.
fn redact_graphql_query(query: &str, redact: bool) -> (String, bool) {
    if !redact {
        return (query.to_owned(), false);
    }
    let bytes = query.as_bytes();
    let mut output = String::with_capacity(query.len());
    let mut index = 0;
    let mut changed = false;
    while index < bytes.len() {
        if is_ident_start(bytes[index]) {
            let start = index;
            index += 1;
            while index < bytes.len() && is_ident_continue(bytes[index]) {
                index += 1;
            }
            let name = &query[start..index];
            if is_sensitive_key(name) {
                let mut probe = skip_json_whitespace(bytes, index);
                if probe < bytes.len() && bytes[probe] == b':' {
                    probe = skip_json_whitespace(bytes, probe + 1);
                    if probe < bytes.len()
                        && bytes[probe] == b'"'
                        && !bytes[probe..].starts_with(b"\"\"\"")
                        && let Some(end) = single_string_end(bytes, probe)
                    {
                        let inner = &query[probe + 1..end];
                        if should_redact_literal(inner) {
                            output.push_str(name);
                            output.push_str(&query[index..probe]);
                            output.push_str("\"<REDACTED>\"");
                            changed = true;
                            index = end + 1;
                            continue;
                        }
                    }
                }
            }
            output.push_str(name);
            continue;
        }
        if bytes[index] == b'"' {
            let end = if bytes[index..].starts_with(b"\"\"\"") {
                block_string_end(bytes, index).map(|end| end + 2)
            } else {
                single_string_end(bytes, index)
            };
            if let Some(end) = end {
                output.push_str(&query[index..=end]);
                index = end + 1;
                continue;
            }
        }
        let character = query[index..].chars().next().unwrap_or(' ');
        output.push(character);
        index += character.len_utf8();
    }
    (output, changed)
}

fn is_ident_start(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'_'
}

fn is_ident_continue(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn skip_json_whitespace(bytes: &[u8], mut index: usize) -> usize {
    while index < bytes.len() && bytes[index].is_ascii_whitespace() {
        index += 1;
    }
    index
}

fn single_string_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut index = start + 1;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index += 2,
            b'"' => return Some(index),
            _ => index += 1,
        }
    }
    None
}

fn block_string_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut index = start + 3;
    while index + 2 < bytes.len() {
        if &bytes[index..index + 3] == b"\"\"\"" {
            return Some(index);
        }
        index += 1;
    }
    None
}

fn is_sensitive_key(name: &str) -> bool {
    let normalized: String = name
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .map(|character| character.to_ascii_lowercase())
        .collect();
    if normalized.is_empty() {
        return false;
    }
    const EXACT: &[&str] = &[
        "auth",
        "authorization",
        "cookie",
        "setcookie",
        "token",
        "secret",
        "password",
        "pass",
        "pw",
        "passwd",
        "pwd",
        "passphrase",
        "apikey",
        "accesskey",
        "secretkey",
        "privatekey",
        "clientsecret",
        "credential",
        "credentials",
        "signature",
        "session",
        "sessionid",
        "sessiontoken",
    ];
    if EXACT.contains(&normalized.as_str()) {
        return true;
    }
    const SUFFIXES: &[&str] = &[
        "token",
        "secret",
        "password",
        "passwd",
        "apikey",
        "accesskey",
        "secretkey",
        "privatekey",
        "credential",
        "credentials",
        "authorization",
        "signature",
        "sessionid",
    ];
    if SUFFIXES
        .iter()
        .any(|suffix| normalized.ends_with(suffix) && normalized.len() > suffix.len())
    {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    const WORDS: &[&str] = &[
        "auth",
        "authorization",
        "token",
        "secret",
        "password",
        "pass",
        "pw",
        "passwd",
        "pwd",
        "passphrase",
        "apikey",
        "credential",
        "credentials",
        "signature",
        "cookie",
    ];
    lower
        .split(|character: char| !character.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .any(|word| WORDS.contains(&word))
}

fn redact_authorization_header(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.contains("{{")
        || trimmed == SECRET_REDACTION
        || trimmed.ends_with(&format!(" {SECRET_REDACTION}"))
    {
        return value.to_owned();
    }
    match trimmed.split_once(char::is_whitespace) {
        Some((scheme, rest)) if !scheme.is_empty() && !rest.trim().is_empty() => {
            format!("{scheme} {SECRET_REDACTION}")
        }
        _ => SECRET_REDACTION.to_owned(),
    }
}

fn redact_literal_value(value: &str, redact: bool) -> (String, bool) {
    let next = redact_value(value, redact);
    let changed = next != value;
    (next, changed)
}

fn redact_url(url: &str, redact: bool) -> (String, bool) {
    if !redact {
        return (url.to_owned(), false);
    }
    let (base, fragment) = match url.split_once('#') {
        Some((base, fragment)) => (base, Some(fragment)),
        None => (url, None),
    };
    let (base, mut changed) = redact_userinfo(base);
    let (mut base, query_changed) = match base.split_once('?') {
        Some((path, query)) => {
            let (query, query_changed) = redact_parameter_list(query);
            (format!("{path}?{query}"), query_changed)
        }
        None => (base, false),
    };
    changed |= query_changed;
    if let Some(fragment) = fragment {
        let (fragment, fragment_changed) = redact_parameter_list(fragment);
        changed |= fragment_changed;
        base.push('#');
        base.push_str(&fragment);
    }
    (base, changed)
}

fn redact_userinfo(url: &str) -> (String, bool) {
    let Some(scheme_end) = url.find("://") else {
        return (url.to_owned(), false);
    };
    let authority_start = scheme_end + 3;
    let rest = &url[authority_start..];
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let Some(at) = authority.rfind('@') else {
        return (url.to_owned(), false);
    };
    let userinfo = &authority[..at];
    if userinfo.is_empty() || userinfo == SECRET_REDACTION || userinfo.contains("{{") {
        return (url.to_owned(), false);
    }
    let mut output = String::with_capacity(url.len());
    output.push_str(&url[..authority_start]);
    output.push_str(SECRET_REDACTION);
    output.push_str(&url[authority_start + at..]);
    (output, true)
}

fn redact_parameter_list(list: &str) -> (String, bool) {
    let mut changed = false;
    let mut parts = Vec::new();
    for part in list.split('&') {
        if let Some((key, value)) = part.split_once('=') {
            let (next, value_changed) = redact_parameter_value(key, value, true);
            if value_changed {
                changed = true;
                parts.push(format!("{key}={next}"));
                continue;
            }
        }
        parts.push(part.to_owned());
    }
    if !changed {
        return (list.to_owned(), false);
    }
    (parts.join("&"), true)
}

/// Validate a workspace-relative file path before it is embedded in a snippet.
fn snippet_path(raw: &str) -> FerroResult<String> {
    let normalized = raw.trim().replace('\\', "/");
    if normalized.is_empty() {
        return Err(unsupported_body(
            "Choose a workspace file for the request body",
        ));
    }
    if normalized.starts_with('/')
        || normalized.contains(':')
        || normalized
            .split('/')
            .any(|segment| segment.is_empty() || segment == "." || segment == "..")
    {
        return Err(unsupported_body(
            "Snippets only support workspace-relative file paths",
        ));
    }
    Ok(normalized)
}

fn has_enabled_authorization_header(headers: &[KeyValuePair]) -> bool {
    headers
        .iter()
        .any(|header| header.enabled && header.key.eq_ignore_ascii_case("authorization"))
}

fn append_query(url: &str, pairs: &[(String, String)]) -> String {
    if pairs.is_empty() {
        return url.to_owned();
    }
    let (base, fragment) = match url.split_once('#') {
        Some((base, fragment)) => (base, Some(fragment)),
        None => (url, None),
    };
    let mut output = base.to_owned();
    for (key, value) in pairs {
        let separator = if output.contains('?') {
            if output.ends_with('?') || output.ends_with('&') {
                ""
            } else {
                "&"
            }
        } else {
            "?"
        };
        output.push_str(separator);
        output.push_str(key);
        output.push('=');
        output.push_str(value);
    }
    if let Some(fragment) = fragment {
        output.push('#');
        output.push_str(fragment);
    }
    output
}

fn format_seconds(timeout_ms: Option<u64>) -> String {
    let millis = timeout_ms
        .unwrap_or(DEFAULT_TIMEOUT_MS)
        .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    if millis.is_multiple_of(1000) {
        return (millis / 1000).to_string();
    }
    let mut text = format!("{:.3}", millis as f64 / 1000.0);
    while text.ends_with('0') {
        text.pop();
    }
    text
}

fn redact_value(value: &str, redact: bool) -> String {
    if redact && should_redact_literal(value) {
        SECRET_REDACTION.to_owned()
    } else {
        value.to_owned()
    }
}

fn should_redact_literal(value: &str) -> bool {
    !value.is_empty() && !value.contains("{{") && value != SECRET_REDACTION
}

fn method_name(method: HttpMethod) -> &'static str {
    match method {
        HttpMethod::Get => "GET",
        HttpMethod::Post => "POST",
        HttpMethod::Put => "PUT",
        HttpMethod::Patch => "PATCH",
        HttpMethod::Delete => "DELETE",
        HttpMethod::Head => "HEAD",
        HttpMethod::Options => "OPTIONS",
    }
}

fn unsupported_body(message: &str) -> FerroError {
    FerroError::new(ErrorCode::InvalidInput, message)
}

fn curl_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn single_quote(value: &str) -> String {
    let mut output = String::with_capacity(value.len() + 2);
    output.push('\'');
    for character in value.chars() {
        match character {
            '\\' => output.push_str("\\\\"),
            '\'' => output.push_str("\\'"),
            '\n' => output.push_str("\\n"),
            '\r' => output.push_str("\\r"),
            '\t' => output.push_str("\\t"),
            _ => output.push(character),
        }
    }
    output.push('\'');
    output
}

fn json_quote(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_owned())
}

fn render_curl(effective: &EffectiveRequest) -> String {
    let mut lines = vec![
        format!("curl --request {}", method_name(effective.method)),
        format!("  --url {}", curl_quote(&effective.url)),
    ];
    for (name, value) in &effective.headers {
        lines.push(format!(
            "  --header {}",
            curl_quote(&format!("{name}: {value}"))
        ));
    }
    match &effective.body {
        SnippetBody::None => {}
        SnippetBody::Raw { text, .. } => lines.push(format!("  --data-raw {}", curl_quote(text))),
        SnippetBody::Form(form) => lines.push(format!("  --data-raw {}", curl_quote(form))),
        SnippetBody::Multipart(parts) => {
            for part in parts {
                let value = match &part.value {
                    SnippetPartValue::Text(value) => format!("{}={}", part.key, value),
                    SnippetPartValue::File(path) => format!("{}=@{}", part.key, path),
                };
                lines.push(format!("  --form {}", curl_quote(&value)));
            }
        }
        SnippetBody::File { path, .. } => lines.push(format!(
            "  --data-binary {}",
            curl_quote(&format!("@{path}"))
        )),
    }
    let mut code = String::new();
    if effective.body.has_file() {
        code.push_str("# Run this snippet from the workspace root.\n");
    }
    code.push_str(&lines.join(" \\\n"));
    code.push('\n');
    code
}

fn render_python(effective: &EffectiveRequest) -> String {
    let mut code = String::new();
    if effective.body.has_file() {
        code.push_str("# Run this snippet from the workspace root.\n\n");
    }
    code.push_str("import requests\n\n");
    if let SnippetBody::Multipart(parts) = &effective.body {
        code.push_str("files = [\n");
        for part in parts {
            match &part.value {
                SnippetPartValue::Text(value) => code.push_str(&format!(
                    "    ({}, (None, {})),\n",
                    json_quote(&part.key),
                    json_quote(value)
                )),
                SnippetPartValue::File(path) => code.push_str(&format!(
                    "    ({}, open({}, 'rb')),\n",
                    json_quote(&part.key),
                    single_quote(path)
                )),
            }
        }
        code.push_str("]\n\n");
    }

    code.push_str("response = requests.request(\n");
    code.push_str(&format!(
        "    {},\n",
        json_quote(method_name(effective.method))
    ));
    code.push_str(&format!("    {},\n", json_quote(&effective.url)));
    if effective.headers.is_empty() {
        code.push_str("    headers={},\n");
    } else {
        code.push_str("    headers={\n");
        for (name, value) in &effective.headers {
            code.push_str(&format!(
                "        {}: {},\n",
                json_quote(name),
                json_quote(value)
            ));
        }
        code.push_str("    },\n");
    }
    match &effective.body {
        SnippetBody::None => {}
        SnippetBody::Raw { text, .. } => {
            code.push_str(&format!("    data={},\n", single_quote(text)))
        }
        SnippetBody::Form(form) => {
            code.push_str(&format!("    data={},\n", single_quote(form)));
        }
        SnippetBody::Multipart(_) => code.push_str("    files=files,\n"),
        SnippetBody::File { path, .. } => {
            code.push_str(&format!("    data=open({}, 'rb'),\n", single_quote(path)))
        }
    }
    code.push_str(&format!("    timeout={},\n", effective.timeout_seconds));
    code.push_str(")\n\nprint(response.status_code)\nprint(response.text)\n");
    code
}

fn render_javascript(effective: &EffectiveRequest) -> String {
    let mut code = String::new();
    if effective.body.has_file() {
        code.push_str(
            "// Run this snippet from the workspace root.\n\nimport { readFile } from 'node:fs/promises'\n\n",
        );
    }
    if let SnippetBody::Multipart(parts) = &effective.body {
        code.push_str("const form = new FormData()\n");
        for part in parts {
            match &part.value {
                SnippetPartValue::Text(value) => code.push_str(&format!(
                    "form.append({}, {})\n",
                    single_quote(&part.key),
                    single_quote(value)
                )),
                SnippetPartValue::File(path) => {
                    let file_name = path.rsplit('/').next().unwrap_or(path);
                    code.push_str(&format!(
                        "form.append({}, await readFile({}), {})\n",
                        single_quote(&part.key),
                        single_quote(path),
                        single_quote(file_name)
                    ));
                }
            }
        }
        code.push('\n');
    }

    code.push_str(&format!(
        "const response = await fetch({}, {{\n",
        single_quote(&effective.url)
    ));
    code.push_str(&format!(
        "  method: {},\n",
        single_quote(method_name(effective.method))
    ));
    if effective.headers.is_empty() {
        code.push_str("  headers: {},\n");
    } else {
        code.push_str("  headers: {\n");
        for (name, value) in &effective.headers {
            code.push_str(&format!(
                "    {}: {},\n",
                single_quote(name),
                single_quote(value)
            ));
        }
        code.push_str("  },\n");
    }
    match &effective.body {
        SnippetBody::None => {}
        SnippetBody::Raw { text, .. } => {
            code.push_str(&format!("  body: {},\n", single_quote(text)))
        }
        SnippetBody::Form(form) => {
            code.push_str(&format!("  body: {},\n", single_quote(form)));
        }
        SnippetBody::Multipart(_) => code.push_str("  body: form,\n"),
        SnippetBody::File { path, .. } => code.push_str(&format!(
            "  body: await readFile({}),\n",
            single_quote(path)
        )),
    }
    code.push_str("})\n\nconsole.log(response.status, await response.text())\n");
    code
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::request::{KeyValuePair, MultipartField, RequestSettings};

    fn request(url: &str) -> RequestFile {
        RequestFile {
            method: HttpMethod::Post,
            url: url.to_owned(),
            ..RequestFile::default()
        }
    }

    fn generate_code(request: &RequestFile, language: SnippetLanguage) -> String {
        generate(request, language, &VariableValues::new(), false)
            .expect("snippet")
            .code
    }

    #[test]
    fn timeout_seconds_are_defaulted_and_clamped() {
        assert_eq!(format_seconds(None), "30");
        assert_eq!(format_seconds(Some(0)), "0.001");
        assert_eq!(format_seconds(Some(500)), "0.5");
        assert_eq!(format_seconds(Some(1500)), "1.5");
        assert_eq!(format_seconds(Some(10_000_000)), "600");
    }

    #[test]
    fn query_params_are_appended_without_reencoding() {
        let mut file = request("https://example.test/items?raw=a%20b#part");
        file.params = vec![KeyValuePair {
            key: "q".to_owned(),
            value: "c%20d".to_owned(),
            enabled: true,
        }];
        let code = generate_code(&file, SnippetLanguage::Curl);
        assert!(code.contains("'https://example.test/items?raw=a%20b&q=c%20d#part'"));
    }

    #[test]
    fn file_bodies_use_workspace_paths_and_note_the_root() {
        let mut file = request("https://example.test/upload");
        file.body = RequestBody::Binary {
            file_path: "data/payload.bin".to_owned(),
        };
        let curl = generate_code(&file, SnippetLanguage::Curl);
        assert!(curl.contains("# Run this snippet from the workspace root."));
        assert!(curl.contains("--data-binary '@data/payload.bin'"));

        let python = generate_code(&file, SnippetLanguage::Python);
        assert!(python.contains("# Run this snippet from the workspace root."));
        assert!(python.contains("data=open('data/payload.bin', 'rb')"));

        let javascript = generate_code(&file, SnippetLanguage::Javascript);
        assert!(javascript.contains("// Run this snippet from the workspace root."));
        assert!(javascript.contains("import { readFile } from 'node:fs/promises'"));
        assert!(javascript.contains("await readFile('data/payload.bin')"));

        file.body = RequestBody::Multipart {
            fields: vec![
                MultipartField {
                    key: "note".to_owned(),
                    value: "hello".to_owned(),
                    enabled: true,
                    kind: MultipartFieldKind::Text,
                    file_path: None,
                },
                MultipartField {
                    key: "file".to_owned(),
                    value: String::new(),
                    enabled: true,
                    kind: MultipartFieldKind::File,
                    file_path: Some("data/avatar.png".to_owned()),
                },
            ],
        };
        let curl = generate_code(&file, SnippetLanguage::Curl);
        assert!(curl.contains("--form 'note=hello'"));
        assert!(curl.contains("--form 'file=@data/avatar.png'"));
        let javascript = generate_code(&file, SnippetLanguage::Javascript);
        assert!(
            javascript
                .contains("form.append('file', await readFile('data/avatar.png'), 'avatar.png')")
        );
    }

    #[test]
    fn file_paths_outside_the_workspace_are_rejected() {
        let mut file = request("https://example.test/upload");
        for path in ["../secret.bin", "C:/Windows/secret.bin", "/etc/passwd"] {
            file.body = RequestBody::Binary {
                file_path: path.to_owned(),
            };
            let error = generate(&file, SnippetLanguage::Curl, &VariableValues::new(), false)
                .expect_err("unsafe path");
            assert_eq!(error.code, ErrorCode::InvalidInput);
        }
    }

    #[test]
    fn json_body_adds_an_auto_content_type() {
        let mut file = request("https://example.test/items");
        file.body = RequestBody::Json {
            raw: "{\"name\":\"Ferro\"}".to_owned(),
        };
        file.settings = RequestSettings {
            timeout_ms: Some(500),
            follow_redirects: None,
        };
        let python = generate_code(&file, SnippetLanguage::Python);
        assert!(python.contains("\"Content-Type\": \"application/json\""));
        assert!(python.contains("timeout=0.5"));
    }

    #[test]
    fn graphql_body_becomes_an_executable_json_snippet() {
        let mut file = request("https://example.test/graphql");
        file.body = RequestBody::Graphql {
            query: "query Viewer($id: ID!) { viewer(id: $id) { id } }".to_owned(),
            variables: "{ \"id\": \"1\" }".to_owned(),
            operation_name: "Viewer".to_owned(),
        };
        let payload = r#"{"query":"query Viewer($id: ID!) { viewer(id: $id) { id } }","operationName":"Viewer","variables":{"id":"1"}}"#;

        let curl = generate_code(&file, SnippetLanguage::Curl);
        assert!(curl.contains("--header 'Content-Type: application/json'"));
        assert!(curl.contains(&format!("--data-raw '{payload}'")));

        let python = generate_code(&file, SnippetLanguage::Python);
        assert!(python.contains("\"Content-Type\": \"application/json\""));
        assert!(python.contains(&format!("data='{payload}'")));

        let javascript = generate_code(&file, SnippetLanguage::Javascript);
        assert!(javascript.contains("'Content-Type': 'application/json'"));
        assert!(javascript.contains(&format!("body: '{payload}'")));

        file.body = RequestBody::Graphql {
            query: "query { viewer { id } }".to_owned(),
            variables: "  ".to_owned(),
            operation_name: "  ".to_owned(),
        };
        let curl = generate_code(&file, SnippetLanguage::Curl);
        assert!(
            curl.contains(r#"--data-raw '{"query":"query { viewer { id } }","variables":{}}'"#)
        );

        file.body = RequestBody::Graphql {
            query: "query { viewer { id } }".to_owned(),
            variables: "{broken".to_owned(),
            operation_name: String::new(),
        };
        let error = generate(&file, SnippetLanguage::Curl, &VariableValues::new(), false)
            .expect_err("invalid variables");
        assert_eq!(error.code, ErrorCode::InvalidInput);
    }
}
