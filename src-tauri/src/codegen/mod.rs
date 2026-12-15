//! cURL, Python and JavaScript snippet generation.
//!
//! Snippets mirror the effective request the HTTP client sends: enabled query
//! params, auth headers or query keys, auto content types and encoded form
//! bodies. Binary bodies and multipart file parts are not supported.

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
    let effective = EffectiveRequest::build(&request, redact)?;
    let code = match language {
        SnippetLanguage::Curl => render_curl(&effective),
        SnippetLanguage::Python => render_python(&effective),
        SnippetLanguage::Javascript => render_javascript(&effective),
    };
    Ok(GeneratedSnippet {
        code,
        used,
        missing,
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
    Multipart(Vec<(String, String)>),
}

impl SnippetBody {
    fn content_type(&self) -> Option<&'static str> {
        match self {
            Self::Raw { content_type, .. } => Some(content_type),
            Self::Form(_) => Some("application/x-www-form-urlencoded"),
            Self::None | Self::Multipart(_) => None,
        }
    }
}

impl EffectiveRequest {
    fn build(request: &RequestFile, redact: bool) -> FerroResult<Self> {
        let explicit_authorization = has_enabled_authorization_header(&request.headers);
        let mut headers: Vec<(String, String)> = request
            .headers
            .iter()
            .filter(|header| header.enabled)
            .map(|header| (header.key.clone(), header.value.clone()))
            .collect();

        let mut query: Vec<(String, String)> = request
            .params
            .iter()
            .filter(|param| param.enabled)
            .map(|param| (param.key.clone(), param.value.clone()))
            .collect();

        if !explicit_authorization {
            match &request.auth {
                AuthConfig::None => {}
                AuthConfig::Bearer { token } => headers.push((
                    "Authorization".to_owned(),
                    format!("Bearer {}", redact_value(token, redact)),
                )),
                AuthConfig::Basic { username, password } => headers.push((
                    "Authorization".to_owned(),
                    format!(
                        "Basic {}",
                        STANDARD.encode(format!("{username}:{}", redact_value(password, redact)))
                    ),
                )),
                AuthConfig::ApiKey {
                    key,
                    value,
                    location: ApiKeyLocation::Header,
                } => headers.push((key.clone(), redact_value(value, redact))),
                AuthConfig::ApiKey {
                    key,
                    value,
                    location: ApiKeyLocation::Query,
                } => query.push((key.clone(), redact_value(value, redact))),
            }
        }

        let body = effective_body(&request.body)?;
        let has_content_type = headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("content-type"));
        if !has_content_type && let Some(content_type) = body.content_type() {
            headers.push(("Content-Type".to_owned(), content_type.to_owned()));
        }

        Ok(Self {
            method: request.method,
            url: append_query(&request.url, &query),
            headers,
            body,
            timeout_seconds: format_seconds(request.settings.timeout_ms),
        })
    }
}

fn effective_body(body: &RequestBody) -> FerroResult<SnippetBody> {
    match body {
        RequestBody::None => Ok(SnippetBody::None),
        RequestBody::Json { raw } => Ok(SnippetBody::Raw {
            text: raw.clone(),
            content_type: "application/json",
        }),
        RequestBody::Text { raw } => Ok(SnippetBody::Raw {
            text: raw.clone(),
            content_type: "text/plain; charset=utf-8",
        }),
        RequestBody::Xml { raw } => Ok(SnippetBody::Raw {
            text: raw.clone(),
            content_type: "application/xml",
        }),
        RequestBody::FormUrlEncoded { fields } => {
            let mut serializer = form_urlencoded::Serializer::new(String::new());
            for field in fields.iter().filter(|field| field.enabled) {
                serializer.append_pair(&field.key, &field.value);
            }
            Ok(SnippetBody::Form(serializer.finish()))
        }
        RequestBody::Multipart { fields } => {
            let mut parts = Vec::new();
            for field in fields.iter().filter(|field| field.enabled) {
                if field.kind == MultipartFieldKind::File {
                    return Err(unsupported_body(
                        "Multipart file parts are not supported in snippets",
                    ));
                }
                parts.push((field.key.clone(), field.value.clone()));
            }
            Ok(SnippetBody::Multipart(parts))
        }
        RequestBody::Binary { .. } => Err(unsupported_body(
            "Binary bodies are not supported in snippets",
        )),
    }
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
    if redact && !value.is_empty() && !value.contains("{{") {
        SECRET_REDACTION.to_owned()
    } else {
        value.to_owned()
    }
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
        SnippetBody::Multipart(fields) => {
            for (key, value) in fields {
                lines.push(format!(
                    "  --form {}",
                    curl_quote(&format!("{key}={value}"))
                ));
            }
        }
    }
    let mut code = lines.join(" \\\n");
    code.push('\n');
    code
}

fn render_python(effective: &EffectiveRequest) -> String {
    let mut code = String::from("import requests\n\n");
    if let SnippetBody::Multipart(fields) = &effective.body {
        code.push_str("files = [\n");
        for (key, value) in fields {
            code.push_str(&format!(
                "    ({}, (None, {})),\n",
                json_quote(key),
                json_quote(value)
            ));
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
    }
    code.push_str(&format!("    timeout={},\n", effective.timeout_seconds));
    code.push_str(")\n\nprint(response.status_code)\nprint(response.text)\n");
    code
}

fn render_javascript(effective: &EffectiveRequest) -> String {
    let mut code = String::new();
    if let SnippetBody::Multipart(fields) = &effective.body {
        code.push_str("const form = new FormData()\n");
        for (key, value) in fields {
            code.push_str(&format!(
                "form.append({}, {})\n",
                single_quote(key),
                single_quote(value)
            ));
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
    fn binary_and_multipart_files_are_rejected() {
        let mut file = request("https://example.test/upload");
        file.body = RequestBody::Binary {
            file_path: "payload.bin".to_owned(),
        };
        let error = generate(&file, SnippetLanguage::Curl, &VariableValues::new(), false)
            .expect_err("binary");
        assert_eq!(error.code, ErrorCode::InvalidInput);

        file.body = RequestBody::Multipart {
            fields: vec![MultipartField {
                key: "file".to_owned(),
                value: String::new(),
                enabled: true,
                kind: MultipartFieldKind::File,
                file_path: Some("payload.bin".to_owned()),
            }],
        };
        let error = generate(&file, SnippetLanguage::Curl, &VariableValues::new(), false)
            .expect_err("multipart file");
        assert_eq!(error.code, ErrorCode::InvalidInput);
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
}
