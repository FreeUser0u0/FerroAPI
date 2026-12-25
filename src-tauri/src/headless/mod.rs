//! Shared headless execution layer for the CLI and MCP server.

mod environment;
mod redact;
mod report;
mod runner;
mod workspace;

use std::fmt;
use std::time::Duration;

use crate::error::FerroError;

pub use self::environment::{ResolvedEnvironment, VariableOverride, parse_variable_overrides};
pub use self::redact::Redactor;
pub(crate) use self::redact::{redact_response_headers, redactor_for, reported_headers_bytes};
pub use self::report::{
    ErrorReport, ReportBody, ReportBodyKind, ReportError, ReportHeader, ReportSize, ReportTiming,
    RequestResult, RequestSummary, ResponseReport, RunReport, RunSummary,
};
pub use self::runner::run_target;
pub use self::workspace::{WorkspaceContext, WorkspaceOrigin, WorkspaceTarget};

/// Default largest response body accepted by the headless runner, in bytes.
pub const DEFAULT_MAX_RESPONSE_BYTES: u64 = 10 * 1024 * 1024;
/// Default largest preview kept in a report, in bytes.
pub const DEFAULT_PREVIEW_BYTES: usize = 256 * 1024;
/// Version of the JSON report schema.
pub const REPORT_SCHEMA_VERSION: u32 = 1;
/// Replacement text for redacted secret values.
pub const REDACTED: &str = "[REDACTED]";

/// Resource limits for a headless run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HeadlessConfig {
    /// Largest response body accepted, in bytes.
    pub max_response_bytes: u64,
    /// Largest preview kept in memory and in reports, in bytes.
    pub preview_bytes: usize,
    /// Optional hard cap for each request exchange.
    pub hard_duration: Option<Duration>,
    /// Optional size limit for each request attachment, in bytes.
    ///
    /// When set, enabled file attachments are validated before any network
    /// access. `None` leaves attachments to the HTTP client's 1 GiB guard.
    pub max_attachment_bytes: Option<u64>,
}

impl Default for HeadlessConfig {
    fn default() -> Self {
        Self {
            max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
            preview_bytes: DEFAULT_PREVIEW_BYTES,
            hard_duration: None,
            max_attachment_bytes: None,
        }
    }
}

/// Options that control one headless run.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RunOptions {
    /// Explicit environment name; overrides the tracked default.
    pub env: Option<String>,
    /// Variable overrides applied after environment values.
    pub overrides: Vec<VariableOverride>,
    /// Stop scheduling requests after the first failed item.
    pub fail_fast: bool,
    /// Resource limits for this run.
    pub limits: HeadlessConfig,
}

/// A setup error that happened before any request could be executed.
///
/// Returning this as a separate error type keeps usage, workspace, target and
/// environment problems distinguishable from item failures inside a report.
#[derive(Debug, Clone)]
pub struct SetupError(FerroError);

impl SetupError {
    pub fn new(error: FerroError) -> Self {
        Self(error)
    }

    /// Borrow the underlying error.
    pub fn error(&self) -> &FerroError {
        &self.0
    }

    /// Consume the wrapper and return the underlying error.
    pub fn into_inner(self) -> FerroError {
        self.0
    }
}

impl From<FerroError> for SetupError {
    fn from(error: FerroError) -> Self {
        Self(error)
    }
}

impl fmt::Display for SetupError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(formatter)
    }
}

impl std::error::Error for SetupError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_limits_match_the_cli_contract() {
        let config = HeadlessConfig::default();
        assert_eq!(config.max_response_bytes, 10 * 1024 * 1024);
        assert_eq!(config.preview_bytes, 256 * 1024);
        assert_eq!(config.hard_duration, None);
        assert_eq!(config.max_attachment_bytes, None);
        assert_eq!(REPORT_SCHEMA_VERSION, 1);
        assert_eq!(REDACTED, "[REDACTED]");
    }
}
