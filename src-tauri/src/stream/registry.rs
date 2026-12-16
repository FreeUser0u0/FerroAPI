use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::Mutex;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::stream::{StreamKind, WsOutgoing};

/// Maximum number of live connections kept open at the same time.
pub const MAX_CONNECTIONS: usize = 16;

struct StreamHandle {
    kind: StreamKind,
    generation: u64,
    cancel: CancellationToken,
    outgoing: Option<mpsc::Sender<WsOutgoing>>,
    auto_reconnect: Option<Arc<AtomicBool>>,
}

/// Active live connections keyed by the id chosen by the frontend.
#[derive(Default)]
pub struct StreamRegistry {
    connections: Mutex<HashMap<String, StreamHandle>>,
    next_generation: Mutex<u64>,
}

/// Registration receipt used to remove exactly the loop that registered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Registration {
    pub generation: u64,
}

impl StreamRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a connection, replacing and cancelling an older one with the same id.
    pub fn register(
        &self,
        connection_id: &str,
        kind: StreamKind,
        cancel: CancellationToken,
        outgoing: Option<mpsc::Sender<WsOutgoing>>,
        auto_reconnect: Option<Arc<AtomicBool>>,
    ) -> FerroResult<Registration> {
        let mut connections = self.connections.lock();
        if let Some(previous) = connections.get(connection_id) {
            previous.cancel.cancel();
        } else if connections.len() >= MAX_CONNECTIONS {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                format!("Close a connection before opening more than {MAX_CONNECTIONS}"),
            ));
        }
        let mut generation = self.next_generation.lock();
        *generation = generation.wrapping_add(1);
        let generation = *generation;
        connections.insert(
            connection_id.to_owned(),
            StreamHandle {
                kind,
                generation,
                cancel,
                outgoing,
                auto_reconnect,
            },
        );
        Ok(Registration { generation })
    }

    /// Toggle automatic reconnect on a live SSE connection.
    pub fn set_auto_reconnect(&self, connection_id: &str, enabled: bool) -> bool {
        let connections = self.connections.lock();
        let Some(flag) = connections
            .get(connection_id)
            .filter(|handle| handle.kind == StreamKind::Sse)
            .and_then(|handle| handle.auto_reconnect.as_ref())
        else {
            return false;
        };
        flag.store(enabled, Ordering::Relaxed);
        true
    }

    /// Remove a connection only when the registered generation still matches.
    pub fn remove(&self, connection_id: &str, generation: u64) -> bool {
        let mut connections = self.connections.lock();
        if connections
            .get(connection_id)
            .is_some_and(|handle| handle.generation == generation)
        {
            connections.remove(connection_id);
            true
        } else {
            false
        }
    }

    /// Cancel and forget a connection. Returns whether it was registered.
    pub fn close(&self, connection_id: &str) -> bool {
        let handle = self.connections.lock().remove(connection_id);
        match handle {
            Some(handle) => {
                handle.cancel.cancel();
                true
            }
            None => false,
        }
    }

    /// Cancel every live connection and clear the registry.
    pub fn close_all(&self) -> usize {
        let mut connections = self.connections.lock();
        let drained: Vec<StreamHandle> = connections.drain().map(|(_, handle)| handle).collect();
        drop(connections);
        let count = drained.len();
        for handle in drained {
            handle.cancel.cancel();
        }
        count
    }

    /// Queue an outgoing WebSocket message. Returns false when the queue is full.
    pub fn send_ws(&self, connection_id: &str, message: WsOutgoing) -> FerroResult<bool> {
        let sender = {
            let connections = self.connections.lock();
            match connections.get(connection_id) {
                Some(handle) if handle.kind == StreamKind::WebSocket => handle.outgoing.clone(),
                Some(_) => None,
                None => {
                    return Err(FerroError::new(
                        ErrorCode::NotFound,
                        "The WebSocket connection is not open",
                    ));
                }
            }
        };
        let Some(sender) = sender else {
            return Err(FerroError::new(
                ErrorCode::NotFound,
                "The WebSocket connection is not open",
            ));
        };
        Ok(sender.try_send(message).is_ok())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    use tokio_util::sync::CancellationToken;

    use super::{MAX_CONNECTIONS, StreamRegistry};
    use crate::error::ErrorCode;
    use crate::models::stream::StreamKind;

    #[test]
    fn registering_the_same_id_replaces_the_previous_token() {
        let registry = StreamRegistry::new();
        let first = CancellationToken::new();
        registry
            .register("one", StreamKind::WebSocket, first.clone(), None, None)
            .expect("first register");
        let second = CancellationToken::new();
        registry
            .register("one", StreamKind::WebSocket, second.clone(), None, None)
            .expect("second register");
        assert!(first.is_cancelled());
        assert!(!second.is_cancelled());
    }

    #[test]
    fn connection_cap_is_enforced() {
        let registry = StreamRegistry::new();
        for index in 0..MAX_CONNECTIONS {
            registry
                .register(
                    &format!("connection-{index}"),
                    StreamKind::Sse,
                    CancellationToken::new(),
                    None,
                    None,
                )
                .expect("register");
        }
        let error = registry
            .register(
                "overflow",
                StreamKind::Sse,
                CancellationToken::new(),
                None,
                None,
            )
            .expect_err("cap must be enforced");
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert_eq!(registry.close_all(), MAX_CONNECTIONS);
    }

    #[test]
    fn remove_requires_the_matching_generation() {
        let registry = StreamRegistry::new();
        let registration = registry
            .register("one", StreamKind::Sse, CancellationToken::new(), None, None)
            .expect("register");
        assert!(!registry.remove("one", registration.generation + 1));
        assert!(registry.remove("one", registration.generation));
        assert!(!registry.remove("one", registration.generation));
    }

    #[test]
    fn auto_reconnect_only_applies_to_sse_connections() {
        let registry = StreamRegistry::new();
        let flag = Arc::new(AtomicBool::new(true));
        registry
            .register(
                "events",
                StreamKind::Sse,
                CancellationToken::new(),
                None,
                Some(flag.clone()),
            )
            .expect("register");
        registry
            .register(
                "socket",
                StreamKind::WebSocket,
                CancellationToken::new(),
                None,
                None,
            )
            .expect("register");

        assert!(registry.set_auto_reconnect("events", false));
        assert!(!flag.load(Ordering::Relaxed));
        assert!(!registry.set_auto_reconnect("socket", false));
        assert!(!registry.set_auto_reconnect("missing", false));
    }
}
