//! Newline-delimited JSON-RPC 2.0 framing and MCP protocol envelopes.

use std::io::{BufRead, ErrorKind};

use serde_json::{Map, Value, json};

/// Maximum accepted input line size, in bytes (1 MiB).
pub const MAX_MESSAGE_BYTES: usize = 1024 * 1024;

/// Legacy initialization-based protocol revisions, in release order.
pub const LEGACY_VERSIONS: [&str; 4] = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
/// Latest legacy revision returned when a client asks for an unknown version.
pub const LATEST_LEGACY_VERSION: &str = "2025-11-25";
/// The only modern stateless revision supported by this server.
pub const MODERN_VERSION: &str = "2026-07-28";
/// Modern revisions advertised by `server/discover` and version errors.
pub const SUPPORTED_MODERN_VERSIONS: [&str; 1] = [MODERN_VERSION];

pub const PROTOCOL_VERSION_KEY: &str = "io.modelcontextprotocol/protocolVersion";
pub const CLIENT_CAPABILITIES_KEY: &str = "io.modelcontextprotocol/clientCapabilities";
pub const SERVER_INFO_KEY: &str = "io.modelcontextprotocol/serverInfo";

pub const SERVER_NAME: &str = "ferro";
pub const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const SERVER_INSTRUCTIONS: &str = "Workspace paths are relative to the workspace root. Use the inspection tools before running a request; request_run sends real network traffic.";

pub const PARSE_ERROR: i64 = -32700;
pub const INVALID_REQUEST: i64 = -32600;
pub const METHOD_NOT_FOUND: i64 = -32601;
pub const INVALID_PARAMS: i64 = -32602;
pub const INTERNAL_ERROR: i64 = -32603;
/// Legacy "Server not initialized" error used before the `initialize` handshake.
pub const SERVER_NOT_INITIALIZED: i64 = -32002;
/// Modern MCP error for an unsupported `protocolVersion`.
pub const UNSUPPORTED_PROTOCOL_VERSION: i64 = -32022;

/// Which MCP era a request or result belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Era {
    Legacy,
    Modern,
}

/// A JSON-RPC error object.
#[derive(Debug, Clone, PartialEq)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

impl RpcError {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }

    pub fn with_data(mut self, data: Value) -> Self {
        self.data = Some(data);
        self
    }

    pub fn parse_error(message: impl Into<String>) -> Self {
        Self::new(PARSE_ERROR, message)
    }

    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::new(INVALID_REQUEST, message)
    }

    pub fn method_not_found(method: &str) -> Self {
        Self::new(METHOD_NOT_FOUND, format!("Method not found: {method}"))
    }

    pub fn invalid_params(message: impl Into<String>) -> Self {
        Self::new(INVALID_PARAMS, message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(INTERNAL_ERROR, message)
    }

    pub fn server_not_initialized() -> Self {
        Self::new(SERVER_NOT_INITIALIZED, "Server not initialized")
    }

    pub fn unsupported_protocol_version(requested: &str) -> Self {
        Self::new(UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version").with_data(json!({
            "supported": SUPPORTED_MODERN_VERSIONS,
            "requested": requested,
        }))
    }
}

/// A JSON-RPC request with a valid string or integer id.
#[derive(Debug, Clone, PartialEq)]
pub struct RpcRequest {
    pub id: Value,
    pub method: String,
    pub params: Option<Value>,
}

/// Decoded incoming message.
#[derive(Debug, Clone, PartialEq)]
pub enum Incoming {
    Request(RpcRequest),
    /// A valid JSON-RPC notification; notifications never receive a response.
    Notification,
    /// Malformed JSON or an invalid JSON-RPC message shape.
    Invalid {
        id: Value,
        error: RpcError,
    },
}

/// Decode one JSON-RPC message from a single input line.
pub fn decode_message(text: &str) -> Incoming {
    let value: Value = match serde_json::from_str(text) {
        Ok(value) => value,
        Err(_) => {
            return Incoming::Invalid {
                id: Value::Null,
                error: RpcError::parse_error("Invalid JSON"),
            };
        }
    };
    let Some(object) = value.as_object() else {
        return invalid_request(Value::Null, "Messages must be JSON objects");
    };
    let has_id = object.contains_key("id");
    let valid_id = object.get("id").is_some_and(is_valid_id);
    let echo_id = if has_id && valid_id {
        object.get("id").cloned().unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return invalid_request(echo_id, "jsonrpc must be \"2.0\"");
    }
    let Some(method) = object.get("method").and_then(Value::as_str) else {
        return invalid_request(echo_id, "method must be a string");
    };
    if !has_id {
        return Incoming::Notification;
    }
    if !valid_id {
        return invalid_request(Value::Null, "id must be a string or integer");
    }
    Incoming::Request(RpcRequest {
        id: echo_id,
        method: method.to_owned(),
        params: object.get("params").cloned(),
    })
}

fn invalid_request(id: Value, message: &str) -> Incoming {
    Incoming::Invalid {
        id,
        error: RpcError::invalid_request(message),
    }
}

fn is_valid_id(value: &Value) -> bool {
    match value {
        Value::String(_) => true,
        Value::Number(number) => number.is_i64() || number.is_u64(),
        _ => false,
    }
}

/// Whether a request opts into the modern stateless era via per-request metadata.
pub fn is_modern_request(params: Option<&Map<String, Value>>) -> bool {
    params
        .and_then(|params| params.get("_meta"))
        .and_then(Value::as_object)
        .is_some_and(|meta| meta.contains_key(PROTOCOL_VERSION_KEY))
}

/// Validate required modern `_meta` fields for the supported revision.
pub fn validate_modern_metadata(params: Option<&Map<String, Value>>) -> Result<(), RpcError> {
    let meta = params
        .and_then(|params| params.get("_meta"))
        .and_then(Value::as_object)
        .ok_or_else(|| RpcError::invalid_params("params._meta must be an object"))?;
    let version = meta.get(PROTOCOL_VERSION_KEY).ok_or_else(|| {
        RpcError::invalid_params(format!("Missing _meta field: {PROTOCOL_VERSION_KEY}"))
    })?;
    let Some(version) = version.as_str() else {
        return Err(RpcError::invalid_params(format!(
            "_meta field {PROTOCOL_VERSION_KEY} must be a string"
        )));
    };
    let capabilities = meta.get(CLIENT_CAPABILITIES_KEY).ok_or_else(|| {
        RpcError::invalid_params(format!("Missing _meta field: {CLIENT_CAPABILITIES_KEY}"))
    })?;
    if !capabilities.is_object() {
        return Err(RpcError::invalid_params(format!(
            "_meta field {CLIENT_CAPABILITIES_KEY} must be an object"
        )));
    }
    if version != MODERN_VERSION {
        return Err(RpcError::unsupported_protocol_version(version));
    }
    Ok(())
}

/// Mirror a supported legacy version, otherwise fall back to the latest one.
pub fn negotiate_legacy_version(requested: &str) -> &'static str {
    LEGACY_VERSIONS
        .iter()
        .copied()
        .find(|version| *version == requested)
        .unwrap_or(LATEST_LEGACY_VERSION)
}

/// One framing read outcome.
#[derive(Debug, PartialEq, Eq)]
pub enum LineOutcome {
    Eof,
    Line(Vec<u8>),
    /// The line exceeded the limit; its remainder was discarded.
    TooLong,
}

/// Read one newline-delimited line with a hard allocation limit.
pub fn read_line_bounded<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> std::io::Result<LineOutcome> {
    // Allow one extra byte while reading so a trailing `\r` before `\n` does
    // not count against the line size limit.
    let hard_limit = max_bytes.saturating_add(1);
    let mut buffer = Vec::new();
    let mut oversized = false;
    let mut saw_data = false;
    loop {
        let available = match reader.fill_buf() {
            Ok(chunk) => chunk,
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        if available.is_empty() {
            if !saw_data {
                return Ok(LineOutcome::Eof);
            }
            return Ok(finish_line(buffer, oversized, max_bytes));
        }
        saw_data = true;
        if let Some(newline) = available.iter().position(|byte| *byte == b'\n') {
            let segment = &available[..newline];
            if !oversized {
                if buffer.len().saturating_add(segment.len()) > hard_limit {
                    oversized = true;
                    buffer.clear();
                } else {
                    buffer.extend_from_slice(segment);
                }
            }
            reader.consume(newline + 1);
            return Ok(finish_line(buffer, oversized, max_bytes));
        }
        let length = available.len();
        if !oversized {
            if buffer.len().saturating_add(length) > hard_limit {
                oversized = true;
                buffer.clear();
            } else {
                buffer.extend_from_slice(available);
            }
        }
        reader.consume(length);
    }
}

fn finish_line(mut buffer: Vec<u8>, oversized: bool, max_bytes: usize) -> LineOutcome {
    if oversized {
        return LineOutcome::TooLong;
    }
    trim_trailing_cr(&mut buffer);
    if buffer.len() > max_bytes {
        return LineOutcome::TooLong;
    }
    LineOutcome::Line(buffer)
}

fn trim_trailing_cr(buffer: &mut Vec<u8>) {
    if buffer.last() == Some(&b'\r') {
        buffer.pop();
    }
}

/// Encode one message as a compact single-line JSON document with a newline.
pub fn encode_message(message: &Value) -> Result<Vec<u8>, serde_json::Error> {
    let mut line = serde_json::to_vec(message)?;
    line.push(b'\n');
    Ok(line)
}

pub fn result_response(id: Value, result: Value) -> Value {
    let mut object = Map::new();
    object.insert("jsonrpc".to_owned(), Value::String("2.0".to_owned()));
    object.insert("id".to_owned(), id);
    object.insert("result".to_owned(), result);
    Value::Object(object)
}

pub fn error_response(id: Value, error: &RpcError) -> Value {
    let mut error_object = Map::new();
    error_object.insert("code".to_owned(), Value::from(error.code));
    error_object.insert("message".to_owned(), Value::String(error.message.clone()));
    if let Some(data) = &error.data {
        error_object.insert("data".to_owned(), data.clone());
    }
    let mut object = Map::new();
    object.insert("jsonrpc".to_owned(), Value::String("2.0".to_owned()));
    object.insert("id".to_owned(), id);
    object.insert("error".to_owned(), Value::Object(error_object));
    Value::Object(object)
}

pub fn server_info() -> Value {
    json!({
        "name": SERVER_NAME,
        "version": SERVER_VERSION,
    })
}

pub fn server_meta() -> Value {
    json!({ SERVER_INFO_KEY: server_info() })
}

pub fn tools_capability() -> Value {
    json!({ "tools": {} })
}

/// Legacy `initialize` result. Legacy results never carry `resultType` or `_meta`.
pub fn legacy_initialize_result(protocol_version: &str) -> Value {
    json!({
        "protocolVersion": protocol_version,
        "capabilities": tools_capability(),
        "serverInfo": server_info(),
        "instructions": SERVER_INSTRUCTIONS,
    })
}

/// Wrap a core result with modern-only fields when serving the modern era.
pub fn complete_result(era: Era, mut result: Map<String, Value>) -> Value {
    if era == Era::Modern {
        result.insert(
            "resultType".to_owned(),
            Value::String("complete".to_owned()),
        );
        result.insert("_meta".to_owned(), server_meta());
    }
    Value::Object(result)
}

/// Modern `server/discover` result.
pub fn discover_result() -> Value {
    let mut result = Map::new();
    result.insert(
        "supportedVersions".to_owned(),
        json!(SUPPORTED_MODERN_VERSIONS),
    );
    result.insert("capabilities".to_owned(), tools_capability());
    result.insert(
        "instructions".to_owned(),
        Value::String(SERVER_INSTRUCTIONS.to_owned()),
    );
    complete_result(Era::Modern, result)
}

#[cfg(test)]
mod tests {
    use std::io::{BufReader, Cursor};

    use super::*;

    fn read_all(input: &[u8], max: usize) -> Vec<LineOutcome> {
        let mut reader = BufReader::new(Cursor::new(input.to_vec()));
        let mut outcomes = Vec::new();
        loop {
            let outcome = read_line_bounded(&mut reader, max).expect("read");
            let done = outcome == LineOutcome::Eof;
            outcomes.push(outcome);
            if done {
                break;
            }
        }
        outcomes
    }

    #[test]
    fn bounded_reader_handles_lf_crlf_eof_and_boundaries() {
        assert_eq!(MAX_MESSAGE_BYTES, 1024 * 1024);
        assert_eq!(
            read_all(b"abc\ndef\r\nlast", 8),
            vec![
                LineOutcome::Line(b"abc".to_vec()),
                LineOutcome::Line(b"def".to_vec()),
                LineOutcome::Line(b"last".to_vec()),
                LineOutcome::Eof,
            ]
        );
        assert_eq!(
            read_all(b"\n\r\n  \n", 8),
            vec![
                LineOutcome::Line(Vec::new()),
                LineOutcome::Line(Vec::new()),
                LineOutcome::Line(b"  ".to_vec()),
                LineOutcome::Eof,
            ]
        );
        assert_eq!(read_all(b"", 8), vec![LineOutcome::Eof]);
        assert_eq!(
            read_all(b"12345678\n", 8),
            vec![LineOutcome::Line(b"12345678".to_vec()), LineOutcome::Eof]
        );
        assert_eq!(
            read_all(b"12345678\r\n", 8),
            vec![LineOutcome::Line(b"12345678".to_vec()), LineOutcome::Eof]
        );
        assert_eq!(
            read_all(b"123456789\r\n", 8),
            vec![LineOutcome::TooLong, LineOutcome::Eof]
        );
        assert_eq!(
            read_all(b"12345678\r", 8),
            vec![LineOutcome::Line(b"12345678".to_vec()), LineOutcome::Eof]
        );
        assert_eq!(
            read_all(b"123456789", 8),
            vec![LineOutcome::TooLong, LineOutcome::Eof]
        );
    }

    #[test]
    fn oversized_lines_are_discarded_and_reading_continues() {
        let input = b"123456789\nok\nxxxxxxxxxxxxxxxxxx";
        assert_eq!(
            read_all(input, 8),
            vec![
                LineOutcome::TooLong,
                LineOutcome::Line(b"ok".to_vec()),
                LineOutcome::TooLong,
                LineOutcome::Eof,
            ]
        );
    }

    #[test]
    fn encoding_is_compact_single_line_json_with_newline() {
        let message = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": {"text": "line one\nline two", "items": [1, 2]},
        });
        let bytes = encode_message(&message).expect("encode");
        assert_eq!(bytes.last(), Some(&b'\n'));
        let body = &bytes[..bytes.len() - 1];
        assert!(!body.contains(&b'\n'));
        assert!(!body.contains(&b'\r'));
        let decoded: Value = serde_json::from_slice(body).expect("decode");
        assert_eq!(decoded, message);
        assert_eq!(
            String::from_utf8(body.to_vec()).expect("utf8"),
            serde_json::to_string(&message).expect("compact")
        );
    }

    #[test]
    fn decode_translates_parse_errors_and_invalid_shapes() {
        assert_eq!(
            decode_message("{ not json"),
            Incoming::Invalid {
                id: Value::Null,
                error: RpcError::parse_error("Invalid JSON"),
            }
        );
        assert_eq!(
            decode_message("{}{}"),
            Incoming::Invalid {
                id: Value::Null,
                error: RpcError::parse_error("Invalid JSON"),
            }
        );
        for text in [
            "[]",
            "null",
            r#"{"jsonrpc":"1.0","id":1,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":1}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":5}"#,
            r#"{"jsonrpc":"2.0","id":null,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":true,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":1.5,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","method":null}"#,
        ] {
            match decode_message(text) {
                Incoming::Invalid { error, .. } => {
                    assert_eq!(error.code, INVALID_REQUEST, "text: {text}");
                }
                other => panic!("expected invalid for {text}: {other:?}"),
            }
        }
        match decode_message(r#"{"jsonrpc":"2.0","id":7,"method":null}"#) {
            Incoming::Invalid { id, error } => {
                assert_eq!(id, json!(7));
                assert_eq!(error.code, INVALID_REQUEST);
            }
            other => panic!("expected invalid: {other:?}"),
        }
        assert_eq!(
            decode_message(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#),
            Incoming::Notification
        );
        assert_eq!(
            decode_message(r#"{"jsonrpc":"2.0","method":"unknown/notification","params":{}}"#),
            Incoming::Notification
        );
        assert_eq!(
            decode_message(
                r#"{"jsonrpc":"2.0","id":"abc","method":"tools/list","params":{"_meta":{}}}"#
            ),
            Incoming::Request(RpcRequest {
                id: json!("abc"),
                method: "tools/list".to_owned(),
                params: Some(json!({"_meta": {}})),
            })
        );
        assert_eq!(
            decode_message(r#"{"jsonrpc":"2.0","id":0,"method":"ping"}"#),
            Incoming::Request(RpcRequest {
                id: json!(0),
                method: "ping".to_owned(),
                params: None,
            })
        );
    }

    #[test]
    fn modern_detection_and_metadata_validation_follow_the_contract() {
        let base = json!({
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
                "io.modelcontextprotocol/clientCapabilities": {}
            }
        });
        let map = base.as_object().expect("object");
        assert!(is_modern_request(Some(map)));
        assert!(validate_modern_metadata(Some(map)).is_ok());

        let missing_protocol = json!({"_meta": {"other": true}});
        assert!(!is_modern_request(missing_protocol.as_object()));
        assert_eq!(
            validate_modern_metadata(missing_protocol.as_object())
                .expect_err("missing version")
                .code,
            INVALID_PARAMS
        );

        let missing_caps = json!({
            "_meta": {"io.modelcontextprotocol/protocolVersion": MODERN_VERSION}
        });
        assert!(is_modern_request(missing_caps.as_object()));
        assert_eq!(
            validate_modern_metadata(missing_caps.as_object())
                .expect_err("missing capabilities")
                .code,
            INVALID_PARAMS
        );

        let bad_caps = json!({
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
                "io.modelcontextprotocol/clientCapabilities": []
            }
        });
        assert_eq!(
            validate_modern_metadata(bad_caps.as_object())
                .expect_err("bad capabilities")
                .code,
            INVALID_PARAMS
        );

        let bad_version_type = json!({
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": 20260728,
                "io.modelcontextprotocol/clientCapabilities": {}
            }
        });
        assert!(is_modern_request(bad_version_type.as_object()));
        assert_eq!(
            validate_modern_metadata(bad_version_type.as_object())
                .expect_err("bad version type")
                .code,
            INVALID_PARAMS
        );

        let unsupported = json!({
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": "1900-01-01",
                "io.modelcontextprotocol/clientCapabilities": {}
            }
        });
        let error =
            validate_modern_metadata(unsupported.as_object()).expect_err("unsupported version");
        assert_eq!(error.code, UNSUPPORTED_PROTOCOL_VERSION);
        assert_eq!(error.message, "Unsupported protocol version");
        assert_eq!(
            error.data,
            Some(json!({"supported": ["2026-07-28"], "requested": "1900-01-01"}))
        );
    }

    #[test]
    fn legacy_versions_mirror_supported_revisions_and_fall_back_to_latest() {
        for version in LEGACY_VERSIONS {
            assert_eq!(negotiate_legacy_version(version), version);
        }
        assert_eq!(
            negotiate_legacy_version("2024-01-01"),
            LATEST_LEGACY_VERSION
        );
        assert_eq!(negotiate_legacy_version(MODERN_VERSION), "2025-11-25");
    }

    #[test]
    fn envelopes_keep_legacy_and_modern_fields_separate() {
        let legacy = legacy_initialize_result("2025-03-26");
        assert_eq!(legacy["protocolVersion"], "2025-03-26");
        assert_eq!(legacy["capabilities"], json!({"tools": {}}));
        assert_eq!(legacy["serverInfo"]["name"], "ferro");
        assert_eq!(legacy["serverInfo"]["version"], SERVER_VERSION);
        assert!(legacy.get("resultType").is_none());
        assert!(legacy.get("_meta").is_none());

        let mut core = Map::new();
        core.insert("ok".to_owned(), Value::Bool(true));
        let modern = complete_result(Era::Modern, core.clone());
        assert_eq!(modern["resultType"], "complete");
        assert_eq!(
            modern["_meta"],
            json!({"io.modelcontextprotocol/serverInfo": {"name": "ferro", "version": SERVER_VERSION}})
        );
        let legacy = complete_result(Era::Legacy, core);
        assert!(legacy.get("resultType").is_none());
        assert!(legacy.get("_meta").is_none());

        let discover = discover_result();
        assert_eq!(discover["resultType"], "complete");
        assert_eq!(discover["supportedVersions"], json!(["2026-07-28"]));
        assert_eq!(discover["capabilities"], json!({"tools": {}}));
        assert_eq!(
            discover["_meta"]["io.modelcontextprotocol/serverInfo"]["name"],
            "ferro"
        );
        assert!(discover["capabilities"].get("resources").is_none());
        assert!(discover["capabilities"].get("prompts").is_none());

        let error = error_response(Value::Null, &RpcError::unsupported_protocol_version("x"));
        assert_eq!(error["id"], Value::Null);
        assert_eq!(error["error"]["code"], -32022);
        assert_eq!(
            error["error"]["data"],
            json!({"supported": ["2026-07-28"], "requested": "x"})
        );
    }
}
