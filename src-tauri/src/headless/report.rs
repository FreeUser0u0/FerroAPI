//! Serialisable report types shared by the CLI and MCP server.

use serde::{Deserialize, Serialize};

use crate::error::{ErrorCode, FerroError};
use crate::models::request::HttpMethod;
use crate::models::response::{BodyEncoding, BodyKind};

use super::REPORT_SCHEMA_VERSION;

/// Complete report for one headless run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunReport {
    pub schema_version: u32,
    pub ok: bool,
    /// Workspace display name.
    pub workspace: String,
    #[serde(default)]
    pub environment: Option<String>,
    pub summary: RunSummary,
    pub results: Vec<RequestResult>,
}

/// Counts of executed requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSummary {
    pub total: usize,
    pub succeeded: usize,
    pub failed: usize,
}

/// Outcome of one request item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestResult {
    /// Workspace-relative path with `/` separators.
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request: Option<RequestSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response: Option<ResponseReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ReportError>,
}

/// Request details safe to include in a report (never auth or header values).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestSummary {
    pub method: HttpMethod,
    pub url: String,
}

/// One response header after redaction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReportHeader {
    pub name: String,
    pub value: String,
}

/// Response timings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportTiming {
    pub ttfb_ms: u64,
    pub total_ms: u64,
}

/// Response byte counts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportSize {
    pub body_bytes: u64,
    pub headers_bytes: u64,
}

/// Body shape in a report.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReportBodyKind {
    Text,
    Binary,
    Empty,
}

impl From<BodyKind> for ReportBodyKind {
    fn from(kind: BodyKind) -> Self {
        match kind {
            BodyKind::Text => Self::Text,
            BodyKind::Binary => Self::Binary,
            BodyKind::Empty => Self::Empty,
        }
    }
}

/// Bounded, redacted response body preview.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportBody {
    pub kind: ReportBodyKind,
    pub encoding: BodyEncoding,
    pub preview: String,
    pub preview_truncated: bool,
    pub total_bytes: u64,
}

/// Completed HTTP response in a report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseReport {
    pub status: u16,
    pub status_text: String,
    pub http_version: String,
    pub headers: Vec<ReportHeader>,
    pub final_url: String,
    pub redirected: bool,
    pub timing: ReportTiming,
    pub size: ReportSize,
    #[serde(default)]
    pub content_type: Option<String>,
    pub body: ReportBody,
    /// True when at least one response field was redacted.
    #[serde(default)]
    pub redacted: bool,
}

/// Item failure in a report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

impl ReportError {
    pub fn from_ferro(error: &FerroError) -> Self {
        Self {
            code: error.code,
            message: error.message.clone(),
            detail: error.detail.clone(),
            path: error.path.clone(),
        }
    }
}

/// Fatal setup/internal error rendered as one JSON document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorReport {
    pub schema_version: u32,
    pub ok: bool,
    pub error: ReportError,
}

impl ErrorReport {
    pub fn from_error(error: &FerroError) -> Self {
        Self {
            schema_version: REPORT_SCHEMA_VERSION,
            ok: false,
            error: ReportError::from_ferro(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_json_uses_camel_case_and_schema_version() {
        let report = RunReport {
            schema_version: REPORT_SCHEMA_VERSION,
            ok: true,
            workspace: "Demo".to_owned(),
            environment: Some("dev".to_owned()),
            summary: RunSummary {
                total: 1,
                succeeded: 1,
                failed: 0,
            },
            results: vec![RequestResult {
                path: "requests/list.ferro.json".to_owned(),
                name: Some("list".to_owned()),
                ok: true,
                request: Some(RequestSummary {
                    method: HttpMethod::Get,
                    url: "https://api.test/list".to_owned(),
                }),
                response: Some(ResponseReport {
                    status: 200,
                    status_text: "OK".to_owned(),
                    http_version: "HTTP/1.1".to_owned(),
                    headers: vec![ReportHeader {
                        name: "content-type".to_owned(),
                        value: "application/json".to_owned(),
                    }],
                    final_url: "https://api.test/list".to_owned(),
                    redirected: false,
                    timing: ReportTiming {
                        ttfb_ms: 2,
                        total_ms: 3,
                    },
                    size: ReportSize {
                        body_bytes: 11,
                        headers_bytes: 20,
                    },
                    content_type: Some("application/json".to_owned()),
                    body: ReportBody {
                        kind: ReportBodyKind::Text,
                        encoding: BodyEncoding::Utf8,
                        preview: "{\"ok\":true}".to_owned(),
                        preview_truncated: false,
                        total_bytes: 11,
                    },
                    redacted: false,
                }),
                error: None,
            }],
        };
        let value = serde_json::to_value(&report).expect("serialize");
        assert_eq!(value["schemaVersion"], 1);
        assert_eq!(value["ok"], true);
        assert_eq!(value["summary"]["succeeded"], 1);
        assert_eq!(value["results"][0]["request"]["method"], "GET");
        assert_eq!(value["results"][0]["response"]["statusText"], "OK");
        assert_eq!(value["results"][0]["response"]["body"]["kind"], "text");
        assert_eq!(value["results"][0]["response"]["body"]["encoding"], "utf8");
        assert!(value["results"][0].get("error").is_none());

        let round_trip: RunReport = serde_json::from_value(value).expect("deserialize");
        assert_eq!(round_trip, report);
    }

    #[test]
    fn error_codes_use_screaming_snake_case() {
        let error = FerroError::new(ErrorCode::InvalidUrl, "Bad URL").with_detail("detail");
        let report = ErrorReport::from_error(&error);
        let value = serde_json::to_value(&report).expect("serialize");
        assert_eq!(value["schemaVersion"], 1);
        assert_eq!(value["ok"], false);
        assert_eq!(value["error"]["code"], "INVALID_URL");
        assert_eq!(value["error"]["message"], "Bad URL");
    }
}
