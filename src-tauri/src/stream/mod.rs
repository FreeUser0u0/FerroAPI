//! Live WebSocket and Server-Sent Events connections.
//!
//! Each connection owns one cancellation token and one bounded event batcher.
//! The registry guarantees that closing a tab, closing the workspace or dropping
//! a task removes the backend work as well as the UI entry.

pub mod batch;
pub mod parser;
pub mod registry;
pub mod sse;
pub mod ws;

pub use batch::EventBatcher;
pub use registry::{MAX_CONNECTIONS, StreamRegistry};
