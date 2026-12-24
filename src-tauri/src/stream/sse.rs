//! Server-Sent Events lifecycle with bounded automatic reconnects.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::Response;
use tokio_util::sync::CancellationToken;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::headless::{Redactor, redactor_for};
use crate::http::client::build_stream_request;
use crate::models::request::{HttpMethod, RequestBody, RequestFile};
use crate::models::response::{BodyEncoding, ResponseHeader};
use crate::models::stream::{
    StreamConnectInput, StreamDirection, StreamEventPayload, StreamKind, StreamMessageKind,
    StreamOpened, StreamStatus, now_millis,
};
use crate::state::AppState;
use crate::stream::EventBatcher;
use crate::stream::parser::{SseEvent, SseParser};
use crate::stream::redact_stream_opened;
use crate::stream::registry::StreamRegistry;
use crate::stream::ws::{EVENT_PREVIEW_BYTES, status_event};
use crate::template::{SecretHandling, resolve_request};

use super::registry::Registration;

/// Timeout for the initial SSE request and each reconnect.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Maximum consecutive reconnect attempts.
pub const MAX_ATTEMPTS: u32 = 10;
/// Highest reconnect delay.
pub const MAX_RETRY_DELAY: Duration = Duration::from_secs(30);

pub async fn connect(
    app: tauri::AppHandle,
    state: &AppState,
    input: StreamConnectInput,
) -> FerroResult<StreamOpened> {
    let environment = state.send_environment(input.environment_override.as_deref())?;
    let mut resolved = resolve_request(&input.request, &environment.values, SecretHandling::Actual);
    if !resolved.missing.is_empty() {
        let mut names = resolved.missing;
        names.sort();
        return Err(
            FerroError::new(ErrorCode::InvalidInput, "Missing environment variables")
                .with_detail(names.join(", ")),
        );
    }
    resolved.request.transport = crate::models::request::RequestTransport::Sse;
    resolved.request.method = HttpMethod::Get;
    resolved.request.body = RequestBody::None;
    let redactor = redactor_for(&environment.values, &resolved.request);

    let client = state.clients.streaming.clone();
    let root = environment.root;
    let response =
        open_stream(&client, &resolved.request, root.as_deref(), None, &redactor).await?;
    let opened = redact_stream_opened(
        opened_from_response(&input.connection_id, &response),
        &redactor,
    );

    let auto_reconnect = Arc::new(AtomicBool::new(input.auto_reconnect));
    let cancel = CancellationToken::new();
    let registration = match state.streams.register(
        &input.connection_id,
        StreamKind::Sse,
        cancel.clone(),
        None,
        Some(auto_reconnect.clone()),
    ) {
        Ok(registration) => registration,
        Err(error) => return Err(error),
    };
    let batcher = EventBatcher::start(app, input.connection_id.clone());
    batcher.send(status_event(
        &input.connection_id,
        StreamStatus::Open,
        Some(opened.status.unwrap_or(200)),
        None,
        None,
    ));

    let context = SseContext {
        connection_id: input.connection_id,
        registry: state.streams.clone(),
        registration,
        batcher,
        client,
        request: resolved.request,
        root,
        auto_reconnect,
        redactor,
    };
    tauri::async_runtime::spawn(run_stream(response, cancel, context));
    Ok(opened)
}

struct SseContext {
    connection_id: String,
    registry: std::sync::Arc<StreamRegistry>,
    registration: Registration,
    batcher: EventBatcher,
    client: reqwest::Client,
    request: RequestFile,
    root: Option<PathBuf>,
    auto_reconnect: Arc<AtomicBool>,
    redactor: Redactor,
}

async fn run_stream(response: Response, cancel: CancellationToken, context: SseContext) {
    let mut parser = SseParser::new();
    let mut attempts = 0_u32;
    let mut retry_hint: Option<Duration> = None;
    let mut last_event_id: Option<String> = None;
    let mut last_error: Option<String> = None;
    let mut next_response = Some(response);

    loop {
        let response = match next_response.take() {
            Some(response) => response,
            None => match open_stream(
                &context.client,
                &context.request,
                context.root.as_deref(),
                last_event_id.as_deref(),
                &context.redactor,
            )
            .await
            {
                Ok(response) => {
                    let status = response.status().as_u16();
                    context.batcher.send(status_event(
                        &context.connection_id,
                        StreamStatus::Open,
                        Some(status),
                        None,
                        Some(attempts),
                    ));
                    response
                }
                Err(error) => {
                    last_error = Some(context.redactor.redact(&error.message));
                    if !context.auto_reconnect.load(Ordering::Relaxed) || attempts >= MAX_ATTEMPTS {
                        finish(&context, StreamStatus::Error, None, last_error.take());
                        return;
                    }
                    attempts += 1;
                    context.batcher.send(StreamEventPayload::Status {
                        connection_id: context.connection_id.clone(),
                        status: StreamStatus::Reconnecting,
                        at: now_millis(),
                        code: None,
                        reason: last_error.take(),
                        message: None,
                        attempt: Some(attempts),
                    });
                    let delay = retry_hint.unwrap_or_else(|| backoff(attempts));
                    tokio::select! {
                        biased;
                        () = cancel.cancelled() => {
                            finish(&context, StreamStatus::Closed, None, None);
                            return;
                        }
                        () = tokio::time::sleep(delay) => {}
                    }
                    if !context.auto_reconnect.load(Ordering::Relaxed) {
                        finish(&context, StreamStatus::Closed, None, None);
                        return;
                    }
                    continue;
                }
            },
        };
        let mut stream = response.bytes_stream();
        loop {
            tokio::select! {
                biased;
                () = cancel.cancelled() => {
                    finish(&context, StreamStatus::Closed, None, None);
                    return;
                }
                chunk = stream.next() => match chunk {
                    Some(Ok(bytes)) => {
                        match parser.feed(&bytes) {
                            Ok(events) => {
                                for event in events {
                                    attempts = 0;
                                    if let Some(retry) = event.retry {
                                        retry_hint = Some(Duration::from_millis(retry.min(30_000)));
                                    }
                                    if let Some(id) = &event.id {
                                        last_event_id = Some(id.clone());
                                    }
                                    let message = message_event(
                                        &context.connection_id,
                                        &context.redactor,
                                        event,
                                    );
                                    context.batcher.send(message);
                                }
                            }
                            Err(error) => {
                                finish(
                                    &context,
                                    StreamStatus::Error,
                                    None,
                                    Some(error.message),
                                );
                                return;
                            }
                        }
                    }
                    Some(Err(error)) => {
                        last_error = Some(
                            context
                                .redactor
                                .redact(&error.without_url().to_string()),
                        );
                        break;
                    }
                    None => break,
                },
            }
        }

        if let Ok(events) = parser.finish() {
            for event in events {
                let message = message_event(&context.connection_id, &context.redactor, event);
                context.batcher.send(message);
            }
        }

        if !context.auto_reconnect.load(Ordering::Relaxed) || attempts >= MAX_ATTEMPTS {
            context.batcher.send(StreamEventPayload::Status {
                connection_id: context.connection_id.clone(),
                status: StreamStatus::Error,
                at: now_millis(),
                code: None,
                reason: None,
                message: last_error
                    .take()
                    .or_else(|| Some("The event stream closed".to_owned())),
                attempt: Some(attempts),
            });
            finish(&context, StreamStatus::Closed, None, None);
            return;
        }

        attempts += 1;
        let delay = retry_hint.unwrap_or_else(|| backoff(attempts));
        context.batcher.send(StreamEventPayload::Status {
            connection_id: context.connection_id.clone(),
            status: StreamStatus::Reconnecting,
            at: now_millis(),
            code: None,
            reason: last_error.take(),
            message: None,
            attempt: Some(attempts),
        });

        tokio::select! {
            biased;
            () = cancel.cancelled() => {
                finish(&context, StreamStatus::Closed, None, None);
                return;
            }
            () = tokio::time::sleep(delay) => {}
        }
        if !context.auto_reconnect.load(Ordering::Relaxed) {
            finish(&context, StreamStatus::Closed, None, None);
            return;
        }

        parser = SseParser::new();
        retry_hint = None;
    }
}

fn message_event(connection_id: &str, redactor: &Redactor, event: SseEvent) -> StreamEventPayload {
    let bytes = u64::try_from(event.data.len()).unwrap_or(u64::MAX);
    let (data, truncated) = clip_text(&redactor.redact(&event.data), EVENT_PREVIEW_BYTES);
    StreamEventPayload::Message {
        connection_id: connection_id.to_owned(),
        direction: StreamDirection::In,
        kind: StreamMessageKind::Text,
        bytes,
        data,
        encoding: BodyEncoding::Utf8,
        truncated,
        at: now_millis(),
        event: event.event.as_deref().map(|name| redactor.redact(name)),
        event_id: event.id.as_deref().map(|id| redactor.redact(id)),
        retry: event.retry,
    }
}

fn finish(context: &SseContext, status: StreamStatus, code: Option<u16>, reason: Option<String>) {
    context
        .registry
        .remove(&context.connection_id, context.registration.generation);
    let reason = reason.map(|text| context.redactor.redact(&text));
    context.batcher.send(status_event(
        &context.connection_id,
        status,
        code,
        reason,
        None,
    ));
}

fn backoff(attempt: u32) -> Duration {
    let exp = 2_u64.saturating_pow(attempt.min(6));
    Duration::from_millis(500_u64.saturating_mul(exp)).min(MAX_RETRY_DELAY)
}

async fn open_stream(
    client: &reqwest::Client,
    request: &RequestFile,
    root: Option<&std::path::Path>,
    last_event_id: Option<&str>,
    redactor: &Redactor,
) -> FerroResult<Response> {
    let built = build_stream_request(client, request, root)
        .await
        .map_err(|error| redactor.redact_error(error))?;
    let mut wire = built.request;
    let headers = wire.headers_mut();
    if !headers.contains_key(reqwest::header::ACCEPT) {
        headers.insert(
            reqwest::header::ACCEPT,
            reqwest::header::HeaderValue::from_static("text/event-stream"),
        );
    }
    if !headers.contains_key(reqwest::header::CACHE_CONTROL) {
        headers.insert(
            reqwest::header::CACHE_CONTROL,
            reqwest::header::HeaderValue::from_static("no-cache"),
        );
    }
    if let Some(last_event_id) = last_event_id {
        let value = reqwest::header::HeaderValue::from_str(last_event_id).map_err(|_| {
            FerroError::new(
                ErrorCode::InvalidInput,
                "The event id is not a valid header value",
            )
        })?;
        headers.insert("last-event-id", value);
    }

    let response = tokio::time::timeout(CONNECT_TIMEOUT, client.execute(wire))
        .await
        .map_err(|_| FerroError::new(ErrorCode::Timeout, "The event stream connection timed out"))?
        .map_err(|error| {
            FerroError::new(ErrorCode::Connect, "Could not open the event stream")
                .with_detail(redactor.redact(&error.without_url().to_string()))
        })?;
    if !response.status().is_success() {
        return Err(FerroError::new(
            ErrorCode::Request,
            "The event stream returned an error status",
        )
        .with_detail(format!("HTTP {}", response.status().as_u16())));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if !content_type
        .to_ascii_lowercase()
        .starts_with("text/event-stream")
    {
        return Err(FerroError::new(
            ErrorCode::Parse,
            "The server did not return an event stream",
        )
        .with_detail(format!("Content-Type: {}", redactor.redact(content_type))));
    }
    Ok(response)
}

fn opened_from_response(connection_id: &str, response: &Response) -> StreamOpened {
    let headers = response
        .headers()
        .iter()
        .filter_map(|(name, value)| {
            Some(ResponseHeader {
                name: name.as_str().to_owned(),
                value: value.to_str().ok()?.to_owned(),
            })
        })
        .collect();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    StreamOpened {
        connection_id: connection_id.to_owned(),
        kind: StreamKind::Sse,
        url: response.url().to_string(),
        status: Some(response.status().as_u16()),
        status_text: response.status().canonical_reason().map(str::to_owned),
        headers,
        content_type,
        opened_at: now_millis(),
    }
}

fn clip_text(text: &str, limit: usize) -> (String, bool) {
    if text.len() <= limit {
        return (text.to_owned(), false);
    }
    let mut end = limit;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_owned(), true)
}

/// Validate that a URL can be used by the SSE transport.
pub fn validate_url(raw: &str) -> FerroResult<()> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|error| {
        FerroError::new(ErrorCode::InvalidUrl, "Invalid URL").with_detail(error.to_string())
    })?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(FerroError::new(
            ErrorCode::InvalidUrl,
            "Event streams require an http:// or https:// URL",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        EVENT_PREVIEW_BYTES, MAX_RETRY_DELAY, backoff, clip_text, message_event, open_stream,
    };
    use crate::headless::Redactor;
    use crate::models::request::{ApiKeyLocation, AuthConfig, HttpMethod, RequestFile};
    use crate::models::stream::{StreamDirection, StreamEventPayload, StreamMessageKind};
    use crate::stream::parser::SseEvent;
    use wiremock::{MockServer, ResponseTemplate};

    #[test]
    fn message_events_redact_payload_event_name_and_id() {
        let secret = "qa-sse-payload-secret-91b2";
        let redactor = Redactor::new([secret]);
        let data = format!("{{\"token\":\"{secret}\",\"n\":1}}");
        let expected_bytes = u64::try_from(data.len()).unwrap();
        let event = SseEvent {
            event: Some(format!("evt-{secret}")),
            data,
            id: Some(format!("id-{secret}")),
            retry: Some(250),
        };
        let payload = message_event("conn-1", &redactor, event);
        let serialized = serde_json::to_string(&payload).unwrap();
        assert!(!serialized.contains(secret));
        let StreamEventPayload::Message {
            direction,
            kind,
            data,
            bytes,
            truncated,
            event,
            event_id,
            retry,
            ..
        } = payload
        else {
            panic!("expected a message event");
        };
        assert_eq!(direction, StreamDirection::In);
        assert_eq!(kind, StreamMessageKind::Text);
        assert_eq!(data, "{\"token\":\"[REDACTED]\",\"n\":1}");
        assert_eq!(bytes, expected_bytes);
        assert!(!truncated);
        assert_eq!(event.as_deref(), Some("evt-[REDACTED]"));
        assert_eq!(event_id.as_deref(), Some("id-[REDACTED]"));
        assert_eq!(retry, Some(250));
    }

    #[test]
    fn message_events_redact_before_clipping_long_payloads() {
        let secret = "qa-sse-clip-secret-4c7d";
        let redactor = Redactor::new([secret]);
        let data = format!("{}{secret}", "a".repeat(EVENT_PREVIEW_BYTES - 4));
        let payload = message_event(
            "conn-2",
            &redactor,
            SseEvent {
                data,
                ..SseEvent::default()
            },
        );
        let serialized = serde_json::to_string(&payload).unwrap();
        assert!(!serialized.contains(secret));
        let StreamEventPayload::Message {
            data, truncated, ..
        } = payload
        else {
            panic!("expected a message event");
        };
        assert!(truncated);
        assert_eq!(data.len(), EVENT_PREVIEW_BYTES);
    }

    #[test]
    fn backoff_grows_and_is_bounded() {
        assert_eq!(backoff(1).as_millis(), 1000);
        assert_eq!(backoff(2).as_millis(), 2000);
        assert_eq!(backoff(10), MAX_RETRY_DELAY);
    }

    #[test]
    fn clips_long_event_data() {
        let (text, truncated) = clip_text("0123456789", 4);
        assert!(truncated);
        assert_eq!(text, "0123");
    }

    #[tokio::test]
    async fn connect_errors_redact_secrets_and_omit_urls() {
        let secret = "qa-sse-secret-7d3f";
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        drop(listener);

        let request = RequestFile {
            transport: crate::models::request::RequestTransport::Sse,
            method: HttpMethod::Get,
            url: format!("http://127.0.0.1:{port}/events"),
            auth: AuthConfig::ApiKey {
                key: "apiKey".to_owned(),
                value: secret.to_owned(),
                location: ApiKeyLocation::Query,
            },
            ..RequestFile::default()
        };
        let redactor = Redactor::new([secret]);
        let client = reqwest::Client::new();
        let error = open_stream(&client, &request, None, None, &redactor)
            .await
            .expect_err("connection refused");
        let serialized = serde_json::to_string(&error).unwrap();
        assert!(!serialized.contains(secret));
        assert!(!serialized.contains("for url"));
    }

    #[tokio::test]
    async fn non_sse_content_type_error_redacts_header_values() {
        let server = MockServer::start().await;
        let secret = "qa-sse-type-secret-1e6a";
        wiremock::Mock::given(wiremock::matchers::method("GET"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("content-type", format!("text/plain; x={secret}").as_str()),
            )
            .mount(&server)
            .await;
        let request = RequestFile {
            transport: crate::models::request::RequestTransport::Sse,
            method: HttpMethod::Get,
            url: format!("{}/events", server.uri()),
            ..RequestFile::default()
        };
        let redactor = Redactor::new([secret]);
        let error = open_stream(&reqwest::Client::new(), &request, None, None, &redactor)
            .await
            .expect_err("wrong content type");
        let serialized = serde_json::to_string(&error).unwrap();
        assert!(!serialized.contains(secret));
        assert!(serialized.contains("[REDACTED]"));
    }
}
