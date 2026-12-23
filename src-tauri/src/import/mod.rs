//! Importers for Postman, Insomnia and Bruno collections, OpenAPI/Swagger
//! documents and cURL commands.
//!
//! Parsing never touches the workspace. A preview is cached in memory, and the
//! apply step consumes it under the workspace guard.

pub mod apply;
pub mod bruno;
pub mod cache;
pub mod curl;
pub mod ferro;
pub mod insomnia;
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
    let metadata = fs::metadata(path).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => {
            FerroError::new(ErrorCode::NotFound, "The import source was not found")
                .with_path(crate::storage::display_path(path))
        }
        _ => io_error(
            "Failed to inspect the import file",
            crate::storage::display_path(path),
            &error,
        ),
    })?;
    if metadata.is_dir() {
        return bruno::parse_collection_dir(path);
    }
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
    if extension(file_name.as_deref()).as_deref() == Some("bru") {
        return bruno::parse_single(&text, file_name.as_deref());
    }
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
    if extension(file_name).as_deref() == Some("bru") {
        return bruno::parse_single(trimmed, file_name);
    }
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        return parse_value(value);
    }

    let extension = extension(file_name);
    let yaml_candidate =
        matches!(extension.as_deref(), Some("yaml" | "yml")) || looks_like_yaml(trimmed);
    if yaml_candidate && let Ok(value) = yaml_serde::from_str::<Value>(trimmed) {
        return parse_value(value);
    }

    if looks_like_curl(trimmed) {
        return curl::parse(trimmed);
    }

    if looks_like_bru(trimmed) {
        return bruno::parse_single(trimmed, file_name);
    }

    Err(FerroError::new(
        ErrorCode::Parse,
        "This file is not a Postman, Insomnia or Bruno export, an OpenAPI document or a cURL command",
    ))
}

fn extension(file_name: Option<&str>) -> Option<String> {
    file_name
        .and_then(|name| name.rsplit_once('.').map(|(_, extension)| extension))
        .map(str::to_ascii_lowercase)
}

fn looks_like_yaml(text: &str) -> bool {
    text.lines().any(|line| {
        let line = line.trim_start();
        line.starts_with("openapi:")
            || line.starts_with("swagger:")
            || line.starts_with("_type:")
            || line.starts_with("__export_format:")
            || line.starts_with("resources:")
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

/// Conservative check for pasted Bruno text so arbitrary prose is not parsed.
fn looks_like_bru(text: &str) -> bool {
    let Some(first) = text.lines().map(str::trim).find(|line| !line.is_empty()) else {
        return false;
    };
    let first = first.trim_end();
    let name = if let Some(name) = first.strip_suffix(" {") {
        name.trim()
    } else if let Some(name) = first.strip_suffix(" [") {
        name.trim()
    } else {
        return false;
    };
    matches!(
        name,
        "meta"
            | "get"
            | "post"
            | "put"
            | "patch"
            | "delete"
            | "head"
            | "options"
            | "trace"
            | "connect"
            | "vars"
            | "vars:secret"
            | "headers"
    )
}

fn parse_value(value: Value) -> FerroResult<ImportPlan> {
    if value.get("openapi").and_then(Value::as_str).is_some() {
        return openapi::parse_document(&value, ImportFormat::OpenApi);
    }
    if value.get("swagger").and_then(Value::as_str).is_some() {
        return openapi::parse_document(&value, ImportFormat::Swagger);
    }
    if is_insomnia_export(&value) {
        return insomnia::parse_export(&value);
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

fn is_insomnia_export(value: &Value) -> bool {
    value.get("resources").and_then(Value::as_array).is_some()
        && (value.get("__export_format").is_some()
            || value.get("_type").and_then(Value::as_str) == Some("export"))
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
    fn detects_an_insomnia_json_export() {
        let plan = parse_document(
            r#"{
                "_type": "export",
                "__export_format": 4,
                "resources": [
                    { "_id": "wrk_1", "_type": "workspace", "name": "Demo" },
                    {
                        "_id": "req_1",
                        "_type": "request",
                        "parentId": "wrk_1",
                        "name": "Ping",
                        "method": "GET",
                        "url": "https://example.test/ping"
                    }
                ]
            }"#,
            Some("insomnia.json"),
        )
        .expect("parse");
        assert_eq!(plan.format, ImportFormat::Insomnia);
        assert_eq!(plan.requests.len(), 1);
    }

    #[test]
    fn detects_an_insomnia_yaml_export() {
        let plan = parse_document(
            "_type: export\n__export_format: 4\nresources:\n  - _id: wrk_1\n    _type: workspace\n    name: Demo\n  - _id: req_1\n    _type: request\n    parentId: wrk_1\n    name: Ping\n    method: GET\n    url: https://example.test/ping\n",
            Some("insomnia.yaml"),
        )
        .expect("parse");
        assert_eq!(plan.format, ImportFormat::Insomnia);
        assert_eq!(plan.requests.len(), 1);
    }

    #[test]
    fn detects_pasted_bruno_request_text() {
        let plan = parse_document(
            "meta {\n  name: Ping\n  type: http\n  seq: 1\n}\n\nget {\n  url: https://example.test/ping\n}\n",
            None,
        )
        .expect("parse");
        assert_eq!(plan.format, ImportFormat::Bruno);
        assert_eq!(plan.requests.len(), 1);
        assert_eq!(plan.requests[0].name, "Ping");
    }

    #[test]
    fn rejects_unknown_documents() {
        let error = parse_document("hello world", None).expect_err("rejected");
        assert_eq!(error.code, crate::error::ErrorCode::Parse);
    }
}
