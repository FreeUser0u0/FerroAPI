use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::http::cache::ResponseCache;
use crate::http::client::HttpClients;
use crate::http::executor::ExecutorConfig;
use crate::import::cache::ImportCache;
use crate::loadtest::ActiveRuns;
use crate::mock::MockServer;
use crate::storage::Workspace;
use crate::stream::StreamRegistry;
use crate::template::VariableValues;

/// Environment selection plus the workspace root needed for file bodies.
pub(crate) struct SendEnvironment {
    pub(crate) root: Option<PathBuf>,
    pub(crate) values: VariableValues,
}

/// Shared application state managed by Tauri.
pub struct AppState {
    pub(crate) clients: HttpClients,
    pub(crate) in_flight: Mutex<HashMap<String, Arc<CancellationToken>>>,
    pub(crate) cache: Mutex<ResponseCache>,
    pub(crate) config: ExecutorConfig,
    pub(crate) workspace: Mutex<Option<Workspace>>,
    pub(crate) mock: Mutex<MockServer>,
    pub(crate) load_tests: Arc<ActiveRuns>,
    pub(crate) streams: Arc<StreamRegistry>,
    pub(crate) imports: Mutex<ImportCache>,
}

impl AppState {
    pub fn new() -> Self {
        Self::with_config(ExecutorConfig::default())
    }

    pub fn with_config(config: ExecutorConfig) -> Self {
        Self {
            clients: HttpClients::new(),
            in_flight: Mutex::new(HashMap::new()),
            cache: Mutex::new(ResponseCache::default()),
            config,
            workspace: Mutex::new(None),
            mock: Mutex::new(MockServer::default()),
            load_tests: Arc::new(ActiveRuns::default()),
            streams: Arc::new(StreamRegistry::new()),
            imports: Mutex::new(ImportCache::default()),
        }
    }

    /// Cancel one active load test. Returns whether it was running.
    pub fn cancel_load_test(&self, run_id: &str) -> bool {
        self.load_tests.cancel(run_id)
    }

    /// Resolve environment values and the workspace root for a send.
    ///
    /// Environment files are read while the workspace lock is held and the
    /// guard is released before any network work starts.
    pub(crate) fn send_environment(&self, requested: Option<&str>) -> FerroResult<SendEnvironment> {
        let guard = self.workspace.lock();
        let Some(workspace) = guard.as_ref() else {
            return if requested.is_some() {
                Err(FerroError::new(
                    ErrorCode::NotFound,
                    "Environment was not found",
                ))
            } else {
                Ok(SendEnvironment {
                    root: None,
                    values: VariableValues::new(),
                })
            };
        };
        let root = workspace.root().to_path_buf();
        let (_environment, values) = workspace.environment_values(requested)?;
        Ok(SendEnvironment {
            root: Some(root),
            values,
        })
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_state_is_send_and_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<AppState>();
    }
}
