use serde::{Deserialize, Serialize};

/// Stable error codes understood by the frontend.
///
/// These values are part of the IPC contract. Do not rename them without updating
/// `src/types/errors.ts` and the UI handlers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    InvalidUrl,
    InvalidInput,
    Timeout,
    Dns,
    Tls,
    Connect,
    Request,
    Redirect,
    Decode,
    ResponseTooLarge,
    Cancelled,
    NotFound,
    Conflict,
    NoWorkspace,
    PathNotAllowed,
    Io,
    Parse,
    Internal,
}

/// Error returned by every Tauri command.
#[derive(Debug, Clone, Serialize, thiserror::Error)]
#[error("{message}")]
#[serde(rename_all = "camelCase")]
pub struct FerroError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

impl FerroError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            detail: None,
            path: None,
        }
    }

    pub fn with_detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }

    pub fn with_path(mut self, path: impl Into<String>) -> Self {
        self.path = Some(path.into());
        self
    }
}

pub type FerroResult<T> = Result<T, FerroError>;

impl From<std::io::Error> for FerroError {
    fn from(error: std::io::Error) -> Self {
        Self::new(ErrorCode::Io, "Filesystem operation failed").with_detail(error.to_string())
    }
}

impl From<serde_json::Error> for FerroError {
    fn from(error: serde_json::Error) -> Self {
        Self::new(ErrorCode::Parse, "Invalid JSON").with_detail(error.to_string())
    }
}
