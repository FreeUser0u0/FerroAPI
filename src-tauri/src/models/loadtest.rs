//! Load-test input, result and progress events.

use serde::{Deserialize, Serialize};

use crate::error::ErrorCode;
use crate::models::request::RequestFile;

/// Smallest number of requests in one run.
pub const MIN_LOAD_TEST_REQUESTS: u32 = 1;
/// Largest number of requests in one run.
pub const MAX_LOAD_TEST_REQUESTS: u32 = 100_000;
/// Smallest load-test concurrency.
pub const MIN_LOAD_TEST_CONCURRENCY: u32 = 1;
/// Largest load-test concurrency.
pub const MAX_LOAD_TEST_CONCURRENCY: u32 = 100;
/// Smallest load-test timeout, in milliseconds.
pub const MIN_LOAD_TEST_TIMEOUT_MS: u64 = 1;
/// Largest load-test timeout, in milliseconds.
pub const MAX_LOAD_TEST_TIMEOUT_MS: u64 = 600_000;
/// Largest number of simultaneously active runs.
pub const MAX_ACTIVE_LOAD_TESTS: usize = 4;

/// One request executed many times.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTestInput {
    pub request: RequestFile,
    #[serde(default)]
    pub environment_override: Option<String>,
    pub requests: u32,
    pub concurrency: u32,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub follow_redirects: Option<bool>,
}

impl LoadTestInput {
    /// Validate the run shape before any network work starts.
    pub fn validate(&self) -> Result<(), String> {
        if !(MIN_LOAD_TEST_REQUESTS..=MAX_LOAD_TEST_REQUESTS).contains(&self.requests) {
            return Err("Requests must be between 1 and 100000".to_owned());
        }
        if !(MIN_LOAD_TEST_CONCURRENCY..=MAX_LOAD_TEST_CONCURRENCY).contains(&self.concurrency) {
            return Err("Concurrency must be between 1 and 100".to_owned());
        }
        if self.concurrency > self.requests {
            return Err("Concurrency cannot exceed the number of requests".to_owned());
        }
        if let Some(timeout) = self.timeout_ms
            && !(MIN_LOAD_TEST_TIMEOUT_MS..=MAX_LOAD_TEST_TIMEOUT_MS).contains(&timeout)
        {
            return Err("Timeout must be between 1 and 600000 ms".to_owned());
        }
        Ok(())
    }
}

/// Latency summary in milliseconds.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTestLatency {
    pub min_ms: f64,
    pub p50_ms: f64,
    pub p90_ms: f64,
    pub p95_ms: f64,
    pub p99_ms: f64,
    pub max_ms: f64,
    pub mean_ms: f64,
}

/// One grouped transport failure.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTestErrorCount {
    pub code: ErrorCode,
    pub message: String,
    pub count: u32,
}

/// One HTTP status bucket.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTestStatusCount {
    pub status: u16,
    pub count: u32,
}

/// Final result of one run.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTestResult {
    pub run_id: String,
    pub total: u32,
    pub completed: u32,
    pub succeeded: u32,
    pub failed: u32,
    pub cancelled: bool,
    pub duration_ms: u64,
    pub requests_per_second: f64,
    pub latency: LoadTestLatency,
    pub statuses: Vec<LoadTestStatusCount>,
    pub errors: Vec<LoadTestErrorCount>,
    pub bytes_received: u64,
}

/// Immediate response to starting a run.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadTestStarted {
    pub run_id: String,
}

/// Events delivered over the Tauri channel.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LoadTestEvent {
    Progress {
        completed: u32,
        total: u32,
        in_flight: u32,
        elapsed_ms: u64,
    },
    Done {
        result: LoadTestResult,
    },
}
