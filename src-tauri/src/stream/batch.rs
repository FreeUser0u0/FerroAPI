use std::time::Duration;

use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc;

use crate::models::stream::{StreamBatch, StreamEventPayload};
use crate::storage::EVENT_STREAM;

/// Flush thresholds for live connection events.
pub const BATCH_MAX_EVENTS: usize = 64;
pub const BATCH_INTERVAL: Duration = Duration::from_millis(50);

/// Bounded, batched bridge between connection tasks and the frontend.
#[derive(Clone)]
pub struct EventBatcher {
    sender: mpsc::UnboundedSender<StreamEventPayload>,
}

impl EventBatcher {
    /// Start the batch worker for one connection.
    pub fn start(app: AppHandle, connection_id: String) -> Self {
        let (sender, receiver) = mpsc::unbounded_channel();
        tauri::async_runtime::spawn(run_batcher(app, connection_id, receiver));
        Self { sender }
    }

    /// Queue one event. The worker flushes after 50 ms or 64 events.
    pub fn send(&self, event: StreamEventPayload) {
        if self.sender.send(event).is_err() {
            log::warn!("Stream event batcher stopped before the connection closed");
        }
    }
}

async fn run_batcher(
    app: AppHandle,
    connection_id: String,
    mut receiver: mpsc::UnboundedReceiver<StreamEventPayload>,
) {
    let mut buffer: Vec<StreamEventPayload> = Vec::with_capacity(BATCH_MAX_EVENTS);
    let mut ticker = tokio::time::interval(BATCH_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            event = receiver.recv() => match event {
                Some(event) => {
                    buffer.push(event);
                    if buffer.len() >= BATCH_MAX_EVENTS {
                        flush(&app, &connection_id, &mut buffer);
                    }
                }
                None => break,
            },
            _ = ticker.tick() => flush(&app, &connection_id, &mut buffer),
        }
    }
    flush(&app, &connection_id, &mut buffer);
}

fn flush(app: &AppHandle, connection_id: &str, buffer: &mut Vec<StreamEventPayload>) {
    if buffer.is_empty() {
        return;
    }
    let batch = StreamBatch {
        connection_id: connection_id.to_owned(),
        events: std::mem::take(buffer),
    };
    if let Err(error) = app.emit(EVENT_STREAM, batch) {
        log::warn!("Failed to emit a stream batch: {error}");
    }
}
