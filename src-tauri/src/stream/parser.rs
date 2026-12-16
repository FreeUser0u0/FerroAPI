//! Pure Server-Sent Events parser.
//!
//! The parser accepts arbitrary transport chunks, handles CRLF and LF line
//! endings, joins multi-line `data:` fields with `\n` and dispatches an event on
//! every blank line.

use crate::error::{ErrorCode, FerroError, FerroResult};

/// Largest accepted single line, in bytes.
pub const MAX_LINE_BYTES: usize = 512 * 1024;
/// Largest accepted event payload, in bytes.
pub const MAX_EVENT_BYTES: usize = 1024 * 1024;

/// One dispatched SSE event.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SseEvent {
    pub event: Option<String>,
    pub data: String,
    pub id: Option<String>,
    pub retry: Option<u64>,
}

/// Incremental SSE line parser.
#[derive(Debug, Default)]
pub struct SseParser {
    buffer: Vec<u8>,
    event: Option<String>,
    data: String,
    id: Option<String>,
    retry: Option<u64>,
    last_event_id: Option<String>,
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// Most recent `id:` seen, used for `Last-Event-ID` on reconnect.
    pub fn last_event_id(&self) -> Option<&str> {
        self.last_event_id.as_deref()
    }

    /// Feed a transport chunk and collect every event completed by it.
    pub fn feed(&mut self, chunk: &[u8]) -> FerroResult<Vec<SseEvent>> {
        let mut events = Vec::new();
        for byte in chunk {
            if *byte == b'\n' {
                let mut line = std::mem::take(&mut self.buffer);
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                self.handle_line(&line, &mut events)?;
            } else {
                self.buffer.push(*byte);
                if self.buffer.len() > MAX_LINE_BYTES {
                    return Err(too_large("An event stream line is too long"));
                }
            }
        }
        Ok(events)
    }

    /// Dispatch a final unterminated line and any pending event at end of stream.
    pub fn finish(&mut self) -> FerroResult<Vec<SseEvent>> {
        let mut events = Vec::new();
        if !self.buffer.is_empty() {
            let line = std::mem::take(&mut self.buffer);
            self.handle_line(&line, &mut events)?;
        }
        self.dispatch(&mut events);
        Ok(events)
    }

    fn handle_line(&mut self, line: &[u8], events: &mut Vec<SseEvent>) -> FerroResult<()> {
        if line.is_empty() {
            self.dispatch(events);
            return Ok(());
        }
        let text = std::str::from_utf8(line).map_err(|_| {
            FerroError::new(ErrorCode::Parse, "The event stream is not valid UTF-8")
        })?;
        if text.starts_with(':') {
            return Ok(());
        }
        let (field, value) = match text.split_once(':') {
            Some((field, value)) => (field, value.strip_prefix(' ').unwrap_or(value)),
            None => (text, ""),
        };
        match field {
            "event" => self.event = Some(value.to_owned()),
            "data" => {
                if !self.data.is_empty() {
                    self.data.push('\n');
                }
                self.data.push_str(value);
                if self.data.len() > MAX_EVENT_BYTES {
                    return Err(too_large("An event stream message is too large"));
                }
            }
            "id" => {
                if !value.contains('\0') {
                    self.id = Some(value.to_owned());
                    self.last_event_id = Some(value.to_owned());
                }
            }
            "retry" => {
                if let Ok(retry) = value.parse::<u64>() {
                    self.retry = Some(retry);
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn dispatch(&mut self, events: &mut Vec<SseEvent>) {
        if self.data.is_empty() {
            self.event = None;
            self.id = None;
            self.retry = None;
            return;
        }
        events.push(SseEvent {
            event: self.event.take(),
            data: std::mem::take(&mut self.data),
            id: self.id.take(),
            retry: self.retry.take(),
        });
    }
}

fn too_large(message: &str) -> FerroError {
    FerroError::new(ErrorCode::ResponseTooLarge, message)
}

#[cfg(test)]
mod tests {
    use super::SseParser;

    #[test]
    fn parses_multi_line_data_and_fields() {
        let mut parser = SseParser::new();
        let events = parser
            .feed(b"event: greeting\ndata: hello\ndata: world\nid: 7\nretry: 1500\n\n")
            .expect("parse");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data, "hello\nworld");
        assert_eq!(events[0].event.as_deref(), Some("greeting"));
        assert_eq!(events[0].id.as_deref(), Some("7"));
        assert_eq!(events[0].retry, Some(1500));
        assert_eq!(parser.last_event_id(), Some("7"));
    }

    #[test]
    fn handles_crlf_and_arbitrary_chunks() {
        let mut parser = SseParser::new();
        assert!(parser.feed(b"data: one\r").expect("first").is_empty());
        let events = parser.feed(b"\n\r\ndata: two\r\n\r\n").expect("second");
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].data, "one");
        assert_eq!(events[1].data, "two");
    }

    #[test]
    fn ignores_comments_and_empty_events() {
        let mut parser = SseParser::new();
        let events = parser
            .feed(b": keep-alive\n\nevent: ping\n\n")
            .expect("parse");
        assert!(events.is_empty());
    }

    #[test]
    fn finish_dispatches_an_unterminated_event() {
        let mut parser = SseParser::new();
        parser.feed(b"data: last").expect("feed");
        let events = parser.finish().expect("finish");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data, "last");
    }

    #[test]
    fn rejects_oversized_lines() {
        let mut parser = SseParser::new();
        let chunk = vec![b'a'; super::MAX_LINE_BYTES + 1];
        assert!(parser.feed(&chunk).is_err());
    }
}
