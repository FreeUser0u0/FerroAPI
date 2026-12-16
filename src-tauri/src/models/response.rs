use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseHeader {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseTiming {
    pub ttfb_ms: u64,
    pub total_ms: u64,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseSize {
    pub body_bytes: u64,
    pub headers_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum BodyKind {
    Text,
    Binary,
    Empty,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BodyEncoding {
    Utf8,
    Base64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseBodyPreview {
    pub kind: BodyKind,
    pub encoding: BodyEncoding,
    pub preview: String,
    pub preview_truncated: bool,
    pub total_bytes: u64,
}

/// Metadata for one completed request. The body itself is cached in Rust and
/// fetched in chunks; only a bounded preview travels over IPC.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponseMeta {
    pub request_id: String,
    pub status: u16,
    pub status_text: String,
    pub http_version: String,
    pub headers: Vec<ResponseHeader>,
    pub url: String,
    pub final_url: String,
    pub redirected: bool,
    pub timing: ResponseTiming,
    pub size: ResponseSize,
    pub content_type: Option<String>,
    pub body: ResponseBodyPreview,
    pub received_at: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BodyChunk {
    pub request_id: String,
    pub offset: u64,
    pub data: String,
    pub encoding: BodyEncoding,
    pub eof: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedResponse {
    pub path: String,
    pub bytes: u64,
}
