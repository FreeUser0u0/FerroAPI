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

use crate::headless::{Redactor, redact_response_headers};
use crate::models::stream::StreamOpened;

/// Strip forbidden headers and redact secrets from stream handshake metadata.
pub(crate) fn redact_stream_opened(mut opened: StreamOpened, redactor: &Redactor) -> StreamOpened {
    let headers = std::mem::take(&mut opened.headers);
    opened.headers = redact_response_headers(headers, redactor).0;
    opened.url = redactor.redact(&opened.url);
    opened.status_text = opened.status_text.map(|text| redactor.redact(&text));
    opened.content_type = opened.content_type.map(|value| redactor.redact(&value));
    opened
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::response::ResponseHeader;
    use crate::models::stream::{StreamKind, StreamOpened};

    #[test]
    fn stream_opened_drops_cookies_and_redacts_urls_and_headers() {
        let secret = "qa-stream-secret-5a9c";
        let redactor = Redactor::new([secret]);
        let opened = StreamOpened {
            connection_id: "conn-1".to_owned(),
            kind: StreamKind::Sse,
            url: format!("https://api.test/events?apiKey={secret}"),
            status: Some(200),
            status_text: Some(format!("OK {secret}")),
            headers: vec![
                ResponseHeader {
                    name: "set-cookie".to_owned(),
                    value: format!("sid={secret}; Path=/"),
                },
                ResponseHeader {
                    name: "x-echo".to_owned(),
                    value: format!("secret {secret}"),
                },
            ],
            content_type: Some(format!("text/event-stream; x={secret}")),
            opened_at: 1,
        };
        let redacted = redact_stream_opened(opened, &redactor);
        let serialized = serde_json::to_string(&redacted).unwrap();
        assert!(!serialized.contains(secret));
        assert!(!serialized.to_ascii_lowercase().contains("set-cookie"));
        assert!(redacted.url.contains("[REDACTED]"));
        assert_eq!(redacted.headers.len(), 1);
        assert_eq!(redacted.headers[0].name, "x-echo");
        assert_eq!(redacted.headers[0].value, "secret [REDACTED]");
    }
}
