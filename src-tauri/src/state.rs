use std::collections::HashMap;
use std::sync::Arc;

use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::http::cache::ResponseCache;
use crate::http::client::HttpClients;
use crate::http::executor::ExecutorConfig;
use crate::storage::Workspace;

/// Shared application state managed by Tauri.
pub struct AppState {
    pub(crate) clients: HttpClients,
    pub(crate) in_flight: Mutex<HashMap<String, Arc<CancellationToken>>>,
    pub(crate) cache: Mutex<ResponseCache>,
    pub(crate) config: ExecutorConfig,
    pub(crate) workspace: Mutex<Option<Workspace>>,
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
        }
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
