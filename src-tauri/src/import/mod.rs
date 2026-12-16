//! Importers for Postman collections, OpenAPI documents, Postman environments
//! and cURL commands.
//!
//! Parsing never touches the workspace. A preview is cached in memory, and the
//! apply step consumes it under the workspace guard.

pub mod apply;
pub mod cache;
pub mod curl;
pub mod naming;
pub mod openapi;
pub mod postman;

use std::fs;
use std::path::Path;

use serde_json::Value;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::import::{ImportFormat, ImportPlan};

use crate::storage::io_error;

/// Largest import source that can be read, in bytes.
pub const MAX_IMPORT_BYTES: u64 = 20 * 1024 * 1024;

/// Read and parse an import file chosen in the native dialog.
pub fn parse_file(path: &Path) -> FerroResult<ImportPlan> {
    let metadata = fs::metadata(path)
        .map_err(|error| io_error("Failed to inspect the import file", "", &error))?;
    if !metadata.is_file() {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "Choose a file to import",
        ));
    }
    if metadata.len() > MAX_IMPORT_BYTES {
        return Err(
            FerroError::new(ErrorCode::InvalidInput, "The import file is too large")
                .with_detail("Limit: 20 MiB"),
        );
    }
    let bytes =
        fs::read(path).map_err(|error| io_error("Failed to read the import file", "", &error))?;
    let text = String::from_utf8(bytes).map_err(|_| {
        FerroError::new(ErrorCode::Parse, "The import file is not valid UTF-8 text")
    })?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::to_owned);
    parse_document(&text, file_name.as_deref())
}

/// Parse pasted text. `kind` may force the cURL parser.
pub fn parse_text(text: &str, kind: Option<&str>) -> FerroResult<ImportPlan> {
    if text.len() as u64 > MAX_IMPORT_BYTES {
        return Err(
            FerroError::new(ErrorCode::InvalidInput, "The pasted text is too large")
                .with_detail("Limit: 20 MiB"),
        );
    }
    match kind.map(str::to_ascii_lowercase).as_deref() {
        Some("curl") => curl::parse(text),
        Some(other) => Err(
            FerroError::new(ErrorCode::InvalidInput, "Unknown import format")
                .with_detail(other.to_owned()),
        ),
        None => parse_document(text, None),
    }
}

/// Detect the format of a document and parse it.
pub fn parse_document(text: &str, file_name: Option<&str>) -> FerroResult<ImportPlan> {
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "The import source is empty",
        ));
    }
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        return parse_value(value);
    }

    let extension = file_name
        .and_then(|name| name.rsplit_once('.').map(|(_, extension)| extension))
        .map(str::to_ascii_lowercase);
    let yaml_candidate =
        matches!(extension.as_deref(), Some("yaml" | "yml")) || looks_like_yaml(trimmed);
    if yaml_candidate && let Ok(value) = yaml_serde::from_str::<Value>(trimmed) {
        return parse_value(value);
    }

    if looks_like_curl(trimmed) {
        return curl::parse(trimmed);
    }

    Err(FerroError::new(
        ErrorCode::Parse,
        "This file is not a Postman collection, an OpenAPI document or a cURL command",
    ))
}

fn looks_like_yaml(text: &str) -> bool {
    text.lines().any(|line| {
        let line = line.trim_start();
        line.starts_with("openapi:") || line.starts_with("swagger:")
    })
}

fn looks_like_curl(text: &str) -> bool {
    let first = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default()
        .to_ascii_lowercase();
    first == "curl" || first.starts_with("curl ") || first.starts_with("curl.exe ")
}

fn parse_value(value: Value) -> FerroResult<ImportPlan> {
    if value.get("openapi").and_then(Value::as_str).is_some() {
        return openapi::parse_document(&value, ImportFormat::OpenApi);
    }
    if value.get("swagger").and_then(Value::as_str).is_some() {
        return openapi::parse_document(&value, ImportFormat::Swagger);
    }
    if is_postman_collection(&value) {
        return postman::parse_collection(&value);
    }
    if is_postman_environment(&value) {
        return postman::parse_environment(&value);
    }
    Err(FerroError::new(
        ErrorCode::Parse,
        "The document is not a supported import format",
    ))
}

fn is_postman_collection(value: &Value) -> bool {
    let Some(info) = value.get("info") else {
        return false;
    };
    let schema = info
        .get("schema")
        .and_then(Value::as_str)
        .unwrap_or_default();
    schema.contains("getpostman.com")
        || info.get("_postman_id").is_some()
        || value.get("item").and_then(Value::as_array).is_some()
}

fn is_postman_environment(value: &Value) -> bool {
    value.get("values").and_then(Value::as_array).is_some()
        && (value.get("_postman_variable_scope").is_some()
            || value.get("name").and_then(Value::as_str).is_some())
}

#[cfg(test)]
mod tests {
    use super::{parse_document, parse_text};
    use crate::models::import::ImportFormat;

    #[test]
    fn detects_a_postman_collection() {
        let plan = parse_document(
            r#"{
                "info": { "name": "Demo", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
                "item": [{ "name": "Ping", "request": { "method": "GET", "url": "https://example.test/ping" } }]
            }"#,
            Some("demo.postman_collection.json"),
        )
        .expect("parse");
        assert_eq!(plan.format, ImportFormat::Postman);
        assert_eq!(plan.requests.len(), 1);
    }

    #[test]
    fn detects_an_openapi_yaml_document() {
        let plan = parse_document(
            "openapi: 3.0.0\ninfo:\n  title: Demo\npaths:\n  /ping:\n    get:\n      summary: Ping\n",
            Some("openapi.yaml"),
        )
        .expect("parse");
        assert_eq!(plan.format, ImportFormat::OpenApi);
        assert_eq!(plan.requests.len(), 1);
    }

    #[test]
    fn detects_a_curl_command_in_text() {
        let plan = parse_text("curl https://example.test/ping", None).expect("parse");
        assert_eq!(plan.format, ImportFormat::Curl);
        assert_eq!(plan.requests.len(), 1);
    }

    #[test]
    fn rejects_unknown_documents() {
        let error = parse_document("hello world", None).expect_err("rejected");
        assert_eq!(error.code, crate::error::ErrorCode::Parse);
    }
}
