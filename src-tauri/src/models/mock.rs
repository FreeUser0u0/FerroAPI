//! Mock route files and server status models.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::request::{HttpMethod, KeyValuePair};

/// Suffix shared by every mock route file.
pub const MOCK_SUFFIX: &str = ".ferro-mock.json";
/// Longest allowed mock path, in characters.
pub const MAX_MOCK_PATH_CHARS: usize = 256;
/// Largest number of headers on one mock route.
pub const MAX_MOCK_HEADERS: usize = 100;
/// Largest response delay, in milliseconds.
pub const MAX_MOCK_DELAY_MS: u64 = 60_000;
/// Largest mock response body, in bytes.
pub const MAX_MOCK_BODY_BYTES: u64 = 1024 * 1024;
/// Largest number of parameter segments in one mock path.
pub const MAX_MOCK_PARAMS: usize = 16;

fn default_version() -> u32 {
    1
}

fn default_path() -> String {
    "/".to_owned()
}

fn default_status() -> u16 {
    200
}

fn default_true() -> bool {
    true
}

/// One mock route as stored on disk and edited in the UI.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MockRoute {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub method: HttpMethod,
    #[serde(default = "default_path")]
    pub path: String,
    #[serde(default = "default_status")]
    pub status: u16,
    #[serde(default)]
    pub headers: Vec<KeyValuePair>,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub delay_ms: u64,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

impl Default for MockRoute {
    fn default() -> Self {
        Self {
            version: 1,
            method: HttpMethod::Get,
            path: "/".to_owned(),
            status: 200,
            headers: Vec::new(),
            body: String::new(),
            delay_ms: 0,
            enabled: true,
            extra: serde_json::Map::new(),
        }
    }
}

impl MockRoute {
    /// Validate the route against the frozen Phase 4 rules.
    pub fn validate(&self) -> FerroResult<()> {
        if self.path.is_empty() {
            return Err(invalid("Mock path is required"));
        }
        if self.path.chars().count() > MAX_MOCK_PATH_CHARS {
            return Err(invalid("Mock path is longer than 256 characters"));
        }
        if !self.path.starts_with('/') {
            return Err(invalid("Mock path must start with /"));
        }
        if self.path.contains('?') || self.path.contains('#') {
            return Err(invalid("Mock path cannot contain ? or #"));
        }
        if self.path.chars().any(char::is_control) {
            return Err(invalid("Mock path cannot contain control characters"));
        }
        let params = self
            .path
            .split('/')
            .filter(|segment| segment.starts_with(':'))
            .count();
        if params > MAX_MOCK_PARAMS {
            return Err(invalid("Mock path has more than 16 parameters"));
        }
        if self.path.split('/').any(|segment| segment == ":") {
            return Err(invalid("Mock parameter names cannot be empty"));
        }
        if !(100..=599).contains(&self.status) {
            return Err(invalid("Mock status must be between 100 and 599"));
        }
        if self.delay_ms > MAX_MOCK_DELAY_MS {
            return Err(invalid("Mock delay cannot exceed 60000 ms"));
        }
        if self.headers.len() > MAX_MOCK_HEADERS {
            return Err(invalid("Mock routes cannot have more than 100 headers"));
        }
        for header in &self.headers {
            validate_header_key(&header.key)?;
            if header.value.contains(['\r', '\n']) {
                return Err(invalid("Mock header values cannot contain line breaks"));
            }
        }
        if self.body.len() as u64 > MAX_MOCK_BODY_BYTES {
            return Err(invalid("Mock body is larger than 1 MiB"));
        }
        Ok(())
    }

    /// The canonical path used for matching: a lone slash, otherwise no trailing slash.
    pub fn normalized_path(&self) -> String {
        let path = self.path.trim_end_matches('/');
        if path.is_empty() {
            "/".to_owned()
        } else {
            path.to_owned()
        }
    }
}

fn validate_header_key(key: &str) -> FerroResult<()> {
    if key.is_empty() {
        return Err(invalid("Mock header names are required"));
    }
    if key.len() > 128 {
        return Err(invalid("Mock header names are limited to 128 characters"));
    }
    if !key.bytes().all(is_token_byte) {
        return Err(invalid("Mock header names contain an invalid character"));
    }
    Ok(())
}

fn is_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric()
        || matches!(
            byte,
            b'!' | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'-'
                | b'.'
                | b'^'
                | b'_'
                | b'`'
                | b'|'
                | b'~'
        )
}

fn invalid(message: &str) -> FerroError {
    FerroError::new(ErrorCode::InvalidInput, message)
}

/// Summary shown in the mock list.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MockSummary {
    pub name: String,
    pub method: HttpMethod,
    pub path: String,
    pub status: u16,
    pub enabled: bool,
}

/// One loaded mock file with its raw-byte hash.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedMock {
    pub name: String,
    pub hash: String,
    pub modified_at: u64,
    pub mock: MockRoute,
}

/// Current state of the embedded mock server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MockStatus {
    pub running: bool,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub route_count: u32,
    pub request_count: u64,
    pub started_at: Option<u64>,
}

impl MockStatus {
    /// Idle status used when no server is running.
    pub fn stopped() -> Self {
        Self {
            running: false,
            host: None,
            port: None,
            route_count: 0,
            request_count: 0,
            started_at: None,
        }
    }
}

/// One entry in the in-memory mock request log.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MockLogEntry {
    pub id: u64,
    pub timestamp: u64,
    pub method: String,
    pub path: String,
    pub status: u16,
    pub duration_ms: u64,
    pub route: Option<String>,
}
