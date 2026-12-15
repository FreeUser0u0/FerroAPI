//! Machine-local application settings.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{ErrorCode, FerroError, FerroResult};

/// Default mock server port.
pub const DEFAULT_MOCK_PORT: u16 = 8787;
/// Default number of load-test requests.
pub const DEFAULT_LOAD_TEST_REQUESTS: u32 = 100;
/// Default load-test concurrency.
pub const DEFAULT_LOAD_TEST_CONCURRENCY: u32 = 10;
/// Default load-test timeout, in milliseconds.
pub const DEFAULT_LOAD_TEST_TIMEOUT_MS: u64 = 30_000;
/// Smallest allowed mock port.
pub const MIN_MOCK_PORT: u16 = 1024;
/// Largest number of load-test requests.
pub const MAX_LOAD_TEST_REQUESTS: u32 = 100_000;
/// Largest load-test concurrency.
pub const MAX_LOAD_TEST_CONCURRENCY: u32 = 100;
/// Largest load-test timeout, in milliseconds.
pub const MAX_LOAD_TEST_TIMEOUT_MS: u64 = 600_000;

fn default_version() -> u32 {
    1
}

fn default_mock_host() -> String {
    "127.0.0.1".to_owned()
}

fn default_mock_port() -> u16 {
    DEFAULT_MOCK_PORT
}

fn default_load_test_requests() -> u32 {
    DEFAULT_LOAD_TEST_REQUESTS
}

fn default_load_test_concurrency() -> u32 {
    DEFAULT_LOAD_TEST_CONCURRENCY
}

fn default_load_test_timeout_ms() -> u64 {
    DEFAULT_LOAD_TEST_TIMEOUT_MS
}

/// User preferences stored in the OS app-config directory.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default = "default_mock_host")]
    pub mock_host: String,
    #[serde(default = "default_mock_port")]
    pub mock_port: u16,
    #[serde(default = "default_load_test_requests")]
    pub load_test_requests: u32,
    #[serde(default = "default_load_test_concurrency")]
    pub load_test_concurrency: u32,
    #[serde(default = "default_load_test_timeout_ms")]
    pub load_test_timeout_ms: u64,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            version: 1,
            mock_host: default_mock_host(),
            mock_port: DEFAULT_MOCK_PORT,
            load_test_requests: DEFAULT_LOAD_TEST_REQUESTS,
            load_test_concurrency: DEFAULT_LOAD_TEST_CONCURRENCY,
            load_test_timeout_ms: DEFAULT_LOAD_TEST_TIMEOUT_MS,
            extra: serde_json::Map::new(),
        }
    }
}

impl AppSettings {
    /// Validate the settings against the frozen Phase 4 rules.
    pub fn validate(&self) -> FerroResult<()> {
        if self.mock_host != "127.0.0.1" && self.mock_host != "0.0.0.0" {
            return Err(invalid("Mock host must be 127.0.0.1 or 0.0.0.0"));
        }
        if self.mock_port < MIN_MOCK_PORT {
            return Err(invalid("Mock port must be between 1024 and 65535"));
        }
        if !(1..=MAX_LOAD_TEST_REQUESTS).contains(&self.load_test_requests) {
            return Err(invalid("Load test requests must be between 1 and 100000"));
        }
        if !(1..=MAX_LOAD_TEST_CONCURRENCY).contains(&self.load_test_concurrency) {
            return Err(invalid("Load test concurrency must be between 1 and 100"));
        }
        if !(1..=MAX_LOAD_TEST_TIMEOUT_MS).contains(&self.load_test_timeout_ms) {
            return Err(invalid("Load test timeout must be between 1 and 600000 ms"));
        }
        Ok(())
    }
}

fn invalid(message: &str) -> FerroError {
    FerroError::new(ErrorCode::InvalidInput, message)
}
