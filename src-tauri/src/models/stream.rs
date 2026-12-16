use serde::{Deserialize, Serialize};

use crate::models::request::RequestFile;
use crate::models::response::{BodyEncoding, ResponseHeader};

/// Transport owned by a live connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StreamKind {
    WebSocket,
    Sse,
}

/// State reported by a live connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StreamStatus {
    Connecting,
    Open,
    Reconnecting,
    Closed,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StreamDirection {
    In,
    Out,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StreamMessageKind {
    Text,
    Binary,
}

/// Handshake information returned when a connection opens.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamOpened {
    pub connection_id: String,
    pub kind: StreamKind,
    pub url: String,
    pub status: Option<u16>,
    pub status_text: Option<String>,
    pub headers: Vec<ResponseHeader>,
    pub content_type: Option<String>,
    pub opened_at: u64,
}

/// Input shared by WebSocket and SSE connection commands.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamConnectInput {
    pub connection_id: String,
    pub request: RequestFile,
    #[serde(default)]
    pub environment_override: Option<String>,
    #[serde(default = "default_auto_reconnect")]
    pub auto_reconnect: bool,
}

fn default_auto_reconnect() -> bool {
    true
}

/// One outgoing WebSocket message.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsOutgoing {
    pub kind: StreamMessageKind,
    /// UTF-8 text, or base64 bytes when `kind` is `binary`.
    pub data: String,
    pub encoding: BodyEncoding,
}

/// One event delivered to the frontend.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum StreamEventPayload {
    #[serde(rename_all = "camelCase")]
    Message {
        connection_id: String,
        direction: StreamDirection,
        kind: StreamMessageKind,
        data: String,
        encoding: BodyEncoding,
        bytes: u64,
        truncated: bool,
        at: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        event: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        retry: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Status {
        connection_id: String,
        status: StreamStatus,
        at: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<u16>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        attempt: Option<u32>,
    },
}

impl StreamEventPayload {
    pub fn connection_id(&self) -> &str {
        match self {
            Self::Message { connection_id, .. } | Self::Status { connection_id, .. } => {
                connection_id
            }
        }
    }
}

/// Batched event envelope emitted under `stream:event`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamBatch {
    pub connection_id: String,
    pub events: Vec<StreamEventPayload>,
}

/// Current timestamp in Unix epoch milliseconds.
pub fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |duration| {
            u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
        })
}
