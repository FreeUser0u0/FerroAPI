//! WebSocket connection lifecycle.

use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio_tungstenite::connect_async_with_config;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderName, HeaderValue, Request};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::headless::{Redactor, redactor_for};
use crate::http::client::{
    apply_query_pairs, auth_header_pairs, has_enabled_authorization_header, header_pairs,
    parse_websocket_url,
};
use crate::models::request::{ApiKeyLocation, AuthConfig, RequestFile};
use crate::models::response::{BodyEncoding, ResponseHeader};
use crate::models::stream::{
    StreamConnectInput, StreamDirection, StreamEventPayload, StreamKind, StreamMessageKind,
    StreamOpened, StreamStatus, WsOutgoing, now_millis,
};
use crate::state::AppState;
use crate::stream::EventBatcher;
use crate::stream::redact_stream_opened;
use crate::stream::registry::StreamRegistry;
use crate::template::{SecretHandling, resolve_request};

use super::registry::Registration;

/// Maximum time allowed for the WebSocket handshake.
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Interval between client pings.
pub const PING_INTERVAL: Duration = Duration::from_secs(30);
/// Largest message kept in one IPC event.
pub const EVENT_PREVIEW_BYTES: usize = 64 * 1024;
/// Largest binary payload included in an event preview.
pub const BINARY_PREVIEW_BYTES: usize = 48 * 1024;

const SKIPPED_HEADERS: [&str; 8] = [
    "host",
    "connection",
    "upgrade",
    "sec-websocket-key",
    "sec-websocket-version",
    "sec-websocket-extensions",
    "content-length",
    "transfer-encoding",
];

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
    resolved.request.transport = crate::models::request::RequestTransport::WebSocket;
    let redactor = redactor_for(&environment.values, &resolved.request);
    let (request, url) =
        build_ws_request(&resolved.request).map_err(|error| redactor.redact_error(error))?;

    let (socket, response) = tokio::time::timeout(
        HANDSHAKE_TIMEOUT,
        connect_async_with_config(request, Some(socket_config()), false),
    )
    .await
    .map_err(|_| FerroError::new(ErrorCode::Timeout, "The WebSocket handshake timed out"))?
    .map_err(|error| handshake_error(&error, &redactor))?;

    let status = response.status().as_u16();
    let headers = response
        .headers()
        .iter()
        .filter_map(|(name, value)| {
            Some(ResponseHeader {
                name: name.as_str().to_owned(),
                value: value.to_str().ok()?.to_owned(),
            })
        })
        .collect::<Vec<_>>();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);

    let cancel = CancellationToken::new();
    let (outgoing_tx, outgoing_rx) = mpsc::channel::<WsOutgoing>(64);
    let registration = match state.streams.register(
        &input.connection_id,
        StreamKind::WebSocket,
        cancel.clone(),
        Some(outgoing_tx),
        None,
    ) {
        Ok(registration) => registration,
        Err(error) => {
            let mut socket = socket;
            let _ = socket.close(None).await;
            return Err(error);
        }
    };

    let opened = redact_stream_opened(
        StreamOpened {
            connection_id: input.connection_id.clone(),
            kind: StreamKind::WebSocket,
            url: url.to_string(),
            status: Some(status),
            status_text: response.status().canonical_reason().map(str::to_owned),
            headers,
            content_type,
            opened_at: now_millis(),
        },
        &redactor,
    );
    let batcher = EventBatcher::start(app, input.connection_id.clone());
    batcher.send(status_event(
        &input.connection_id,
        StreamStatus::Open,
        Some(status),
        None,
        None,
    ));

    let context = WsContext {
        connection_id: input.connection_id,
        registry: state.streams.clone(),
        registration,
        batcher,
        redactor,
    };
    tauri::async_runtime::spawn(run_socket(socket, outgoing_rx, cancel, context));
    Ok(opened)
}

fn handshake_error(error: &impl std::fmt::Display, redactor: &Redactor) -> FerroError {
    FerroError::new(
        ErrorCode::Connect,
        "Could not open the WebSocket connection",
    )
    .with_detail(redactor.redact(&error.to_string()))
}

struct WsContext {
    connection_id: String,
    registry: std::sync::Arc<StreamRegistry>,
    registration: Registration,
    batcher: EventBatcher,
    redactor: Redactor,
}

async fn run_socket(
    mut socket: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    mut outgoing: mpsc::Receiver<WsOutgoing>,
    cancel: CancellationToken,
    context: WsContext,
) {
    let mut ping = tokio::time::interval(PING_INTERVAL);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    ping.tick().await;
    let mut close_reason: Option<String> = None;

    loop {
        tokio::select! {
            biased;
            () = cancel.cancelled() => {
                let _ = tokio::time::timeout(
                    Duration::from_secs(2),
                    socket.close(None),
                )
                .await;
                break;
            }
            message = outgoing.recv() => {
                let Some(message) = message else { break };
                let outgoing_event = match encode_outgoing(&message) {
                    Ok((wire, kind, bytes, data, encoding)) => {
                        if socket.send(wire).await.is_err() {
                            close_reason = Some("The connection closed while sending".to_owned());
                            break;
                        }
                        let data = redact_outgoing_data(&context.redactor, kind, data);
                        Some(StreamEventPayload::Message {
                            connection_id: context.connection_id.clone(),
                            direction: StreamDirection::Out,
                            kind,
                            data,
                            encoding,
                            bytes,
                            truncated: false,
                            at: now_millis(),
                            event: None,
                            event_id: None,
                            retry: None,
                        })
                    }
                    Err(error) => {
                        close_reason = Some(context.redactor.redact(&error.message));
                        break;
                    }
                };
                if let Some(event) = outgoing_event {
                    context.batcher.send(event);
                }
            }
            message = socket.next() => match message {
                Some(Ok(Message::Text(text))) => {
                    context.batcher.send(incoming_text_event(
                        &context.connection_id,
                        &context.redactor,
                        text.as_str(),
                    ));
                }
                Some(Ok(Message::Binary(bytes))) => {
                    let preview_len = bytes.len().min(BINARY_PREVIEW_BYTES);
                    let data = STANDARD.encode(&bytes[..preview_len]);
                    context.batcher.send(StreamEventPayload::Message {
                        connection_id: context.connection_id.clone(),
                        direction: StreamDirection::In,
                        kind: StreamMessageKind::Binary,
                        bytes: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
                        data,
                        encoding: BodyEncoding::Base64,
                        truncated: preview_len < bytes.len(),
                        at: now_millis(),
                        event: None,
                        event_id: None,
                        retry: None,
                    });
                }
                Some(Ok(Message::Ping(payload))) => {
                    if socket.send(Message::Pong(payload)).await.is_err() {
                        close_reason = Some("The connection stopped responding".to_owned());
                        break;
                    }
                }
                Some(Ok(Message::Close(frame))) => {
                    close_reason = frame.map(|frame| {
                        context.redactor.redact(frame.reason.as_ref())
                    });
                    break;
                }
                Some(Ok(Message::Pong(_) | Message::Frame(_))) => {}
                Some(Err(error)) => {
                    close_reason = Some(context.redactor.redact(&error.to_string()));
                    break;
                }
                None => break,
            },
            _ = ping.tick() => {
                if socket.send(Message::Ping(Vec::new().into())).await.is_err() {
                    close_reason = Some("The connection stopped responding".to_owned());
                    break;
                }
            }
        }
    }

    context
        .registry
        .remove(&context.connection_id, context.registration.generation);
    context.batcher.send(status_event(
        &context.connection_id,
        StreamStatus::Closed,
        None,
        close_reason,
        None,
    ));
}

fn incoming_text_event(connection_id: &str, redactor: &Redactor, text: &str) -> StreamEventPayload {
    let (data, truncated) = clip_text(&redactor.redact(text), EVENT_PREVIEW_BYTES);
    StreamEventPayload::Message {
        connection_id: connection_id.to_owned(),
        direction: StreamDirection::In,
        kind: StreamMessageKind::Text,
        bytes: u64::try_from(text.len()).unwrap_or(u64::MAX),
        data,
        encoding: BodyEncoding::Utf8,
        truncated,
        at: now_millis(),
        event: None,
        event_id: None,
        retry: None,
    }
}

/// Redact the displayed copy of outgoing text without touching the wire payload.
fn redact_outgoing_data(redactor: &Redactor, kind: StreamMessageKind, data: String) -> String {
    match kind {
        StreamMessageKind::Text => redactor.redact(&data),
        StreamMessageKind::Binary => data,
    }
}

fn encode_outgoing(
    message: &WsOutgoing,
) -> FerroResult<(Message, StreamMessageKind, u64, String, BodyEncoding)> {
    match message.kind {
        StreamMessageKind::Text => {
            if message.encoding != BodyEncoding::Utf8 {
                return Err(FerroError::new(
                    ErrorCode::InvalidInput,
                    "Text messages must be UTF-8",
                ));
            }
            let bytes = u64::try_from(message.data.len()).unwrap_or(u64::MAX);
            Ok((
                Message::text(message.data.clone()),
                StreamMessageKind::Text,
                bytes,
                message.data.clone(),
                BodyEncoding::Utf8,
            ))
        }
        StreamMessageKind::Binary => {
            let bytes = match message.encoding {
                BodyEncoding::Base64 => STANDARD.decode(&message.data).map_err(|_| {
                    FerroError::new(
                        ErrorCode::InvalidInput,
                        "Binary messages must be valid base64",
                    )
                })?,
                BodyEncoding::Utf8 => message.data.clone().into_bytes(),
            };
            let len = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
            let preview_len = bytes.len().min(BINARY_PREVIEW_BYTES);
            let data = STANDARD.encode(&bytes[..preview_len]);
            Ok((
                Message::binary(bytes),
                StreamMessageKind::Binary,
                len,
                data,
                BodyEncoding::Base64,
            ))
        }
    }
}

/// Build a handshake request from a resolved request file.
pub fn build_ws_request(file: &RequestFile) -> FerroResult<(Request<()>, Url)> {
    let mut url = websocket_url(&file.url)?;
    let explicit_authorization = has_enabled_authorization_header(&file.headers);
    let mut query: Vec<(String, String)> = file
        .params
        .iter()
        .filter(|param| param.enabled)
        .map(|param| (param.key.clone(), param.value.clone()))
        .collect();
    if !explicit_authorization
        && let AuthConfig::ApiKey {
            key,
            value,
            location: ApiKeyLocation::Query,
        } = &file.auth
    {
        query.push((key.clone(), value.clone()));
    }
    apply_query_pairs(&mut url, &query);

    let mut request = url.as_str().into_client_request().map_err(|error| {
        FerroError::new(ErrorCode::InvalidUrl, "Could not build the WebSocket URL")
            .with_detail(error.to_string())
    })?;
    for (name, value) in header_pairs(&file.headers)? {
        if SKIPPED_HEADERS.contains(&name.to_ascii_lowercase().as_str()) {
            continue;
        }
        append_header(request.headers_mut(), &name, &value)?;
    }
    if !explicit_authorization {
        for (name, value) in auth_header_pairs(&file.auth)? {
            append_header(request.headers_mut(), &name, &value)?;
        }
    }
    Ok((request, url))
}

fn append_header(
    headers: &mut tokio_tungstenite::tungstenite::http::HeaderMap,
    name: &str,
    value: &str,
) -> FerroResult<()> {
    let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| {
        FerroError::new(
            ErrorCode::InvalidInput,
            format!("Invalid header name: {name}"),
        )
    })?;
    let value = HeaderValue::from_str(value).map_err(|_| {
        FerroError::new(
            ErrorCode::InvalidInput,
            format!("Invalid value for header {name}"),
        )
    })?;
    headers.append(name, value);
    Ok(())
}

fn websocket_url(raw: &str) -> FerroResult<Url> {
    let trimmed = raw.trim();
    let converted = if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        trimmed.to_owned()
    };
    parse_websocket_url(&converted)
}

/// WebSocket configuration with bounded frame and message sizes.
pub fn socket_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_frame_size(Some(1024 * 1024))
        .max_message_size(Some(8 * 1024 * 1024))
}

pub fn status_event(
    connection_id: &str,
    status: StreamStatus,
    code: Option<u16>,
    reason: Option<String>,
    attempt: Option<u32>,
) -> StreamEventPayload {
    StreamEventPayload::Status {
        connection_id: connection_id.to_owned(),
        status,
        at: now_millis(),
        code,
        reason,
        message: None,
        attempt,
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

#[cfg(test)]
mod tests {
    use super::{
        build_ws_request, clip_text, incoming_text_event, redact_outgoing_data, websocket_url,
    };
    use crate::models::request::{
        ApiKeyLocation, AuthConfig, HttpMethod, KeyValuePair, RequestFile, RequestTransport,
    };
    use crate::models::response::BodyEncoding;
    use crate::models::stream::{StreamDirection, StreamEventPayload, StreamMessageKind};

    #[test]
    fn stream_text_payloads_redact_secrets_and_keep_binary_previews() {
        use crate::headless::Redactor;

        let secret = "qa-ws-payload-secret-8e1f";
        let redactor = Redactor::new([secret]);
        let text = format!("hello {secret}");
        let incoming = incoming_text_event("conn-1", &redactor, &text);
        let serialized = serde_json::to_string(&incoming).unwrap();
        assert!(!serialized.contains(secret));
        let StreamEventPayload::Message {
            direction,
            data,
            bytes,
            encoding,
            truncated,
            ..
        } = incoming
        else {
            panic!("expected a message event");
        };
        assert_eq!(direction, StreamDirection::In);
        assert_eq!(data, "hello [REDACTED]");
        assert_eq!(bytes, u64::try_from(text.len()).unwrap());
        assert_eq!(encoding, BodyEncoding::Utf8);
        assert!(!truncated);

        let outgoing = redact_outgoing_data(
            &redactor,
            StreamMessageKind::Text,
            format!("token={secret}"),
        );
        assert_eq!(outgoing, "token=[REDACTED]");
        let binary = "c2VjcmV0".to_owned();
        assert_eq!(
            redact_outgoing_data(&redactor, StreamMessageKind::Binary, binary.clone()),
            binary
        );
    }

    #[test]
    fn converts_http_schemes_and_rejects_others() {
        assert_eq!(
            websocket_url("https://example.test/socket")
                .expect("wss")
                .as_str(),
            "wss://example.test/socket"
        );
        assert_eq!(
            websocket_url("ws://example.test/socket")
                .expect("ws")
                .as_str(),
            "ws://example.test/socket"
        );
        assert!(websocket_url("ftp://example.test").is_err());
    }

    #[test]
    fn builds_handshake_headers_and_query_pairs() {
        let mut file = RequestFile {
            transport: RequestTransport::WebSocket,
            method: HttpMethod::Get,
            url: "wss://example.test/socket".to_owned(),
            ..RequestFile::default()
        };
        file.params = vec![KeyValuePair {
            key: "token".to_owned(),
            value: "abc".to_owned(),
            enabled: true,
        }];
        file.headers = vec![KeyValuePair {
            key: "X-Test".to_owned(),
            value: "yes".to_owned(),
            enabled: true,
        }];
        file.auth = AuthConfig::ApiKey {
            key: "apiKey".to_owned(),
            value: "secret".to_owned(),
            location: ApiKeyLocation::Query,
        };
        let (request, url) = build_ws_request(&file).expect("build");
        assert_eq!(url.query(), Some("token=abc&apiKey=secret"));
        assert_eq!(request.headers().get("x-test").expect("header"), "yes");
    }

    #[test]
    fn clips_text_on_a_character_boundary() {
        let (text, truncated) = clip_text("ab€d", 4);
        assert!(truncated);
        assert_eq!(text, "ab");
    }

    #[test]
    fn handshake_errors_redact_urls_and_credentials() {
        use crate::headless::Redactor;

        let secret = "qa-ws-secret-4c8b";
        let redactor = Redactor::new([secret]);
        let error = super::handshake_error(
            &format!("handshake failed for wss://example.test/socket?apiKey={secret}"),
            &redactor,
        );
        let serialized = serde_json::to_string(&error).unwrap();
        assert!(!serialized.contains(secret));
        assert!(
            error
                .detail
                .as_deref()
                .is_some_and(|detail| detail.contains("[REDACTED]"))
        );
    }
}
