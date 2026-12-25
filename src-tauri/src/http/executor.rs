use std::sync::Arc;

use bytes::Bytes;
use tokio_util::sync::CancellationToken;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::headless::{Redactor, redact_response_headers, redactor_for, reported_headers_bytes};
use crate::http::body;
use crate::http::cache::CachedResponse;
use crate::http::execution::{ExchangeConfig, ExchangeOutcome, execute};
use crate::models::request::SendRequestInput;
use crate::models::response::{
    BodyChunk, BodyEncoding, HttpResponseMeta, ResponseSize, SavedResponse,
};
use crate::state::AppState;
use crate::template::{SecretHandling, resolve_request};

pub(crate) use crate::http::execution::map_reqwest_error;

pub const DEFAULT_MAX_BODY_BYTES: u64 = 100 * 1024 * 1024;
pub const MAX_CHUNK_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExecutorConfig {
    pub max_body_bytes: u64,
    pub preview_limit_bytes: usize,
}

impl Default for ExecutorConfig {
    fn default() -> Self {
        Self {
            max_body_bytes: DEFAULT_MAX_BODY_BYTES,
            preview_limit_bytes: body::DEFAULT_PREVIEW_BYTES,
        }
    }
}

/// Execute a request while tracking it for cancellation.
pub async fn send(state: &AppState, input: SendRequestInput) -> FerroResult<HttpResponseMeta> {
    let request_id = input.request_id.clone();
    let token = Arc::new(CancellationToken::new());
    let previous = state
        .in_flight
        .lock()
        .insert(request_id.clone(), Arc::clone(&token));
    if let Some(previous) = previous {
        previous.cancel();
    }

    let outcome = tokio::select! {
        biased;
        () = token.cancelled() => Err(cancelled_error()),
        result = execute_request(state, &input) => result,
    };

    {
        let mut in_flight = state.in_flight.lock();
        let is_current = in_flight
            .get(&request_id)
            .is_some_and(|current| Arc::ptr_eq(current, &token));
        if is_current {
            in_flight.remove(&request_id);
        }
    }

    outcome
}

async fn execute_request(
    state: &AppState,
    input: &SendRequestInput,
) -> FerroResult<HttpResponseMeta> {
    let environment = state.send_environment(input.environment_override.as_deref())?;
    let resolved = resolve_request(&input.request, &environment.values, SecretHandling::Actual);
    let redactor = redactor_for(&environment.values, &resolved.request);
    if !resolved.missing.is_empty() {
        let mut names = resolved.missing;
        names.sort();
        return Err(
            FerroError::new(ErrorCode::InvalidInput, "Missing environment variables")
                .with_detail(names.join(", ")),
        );
    }
    let mut outcome = execute(
        &state.clients,
        &resolved.request,
        environment.root.as_deref(),
        ExchangeConfig {
            max_body_bytes: state.config.max_body_bytes,
            preview_limit_bytes: state.config.preview_limit_bytes,
            hard_timeout: None,
        },
    )
    .await
    .map_err(|error| redactor.redact_error(error))?;
    redact_outcome(&mut outcome, &redactor, state.config.preview_limit_bytes);
    let request_id = input.request_id.clone();
    let body_bytes = u64::try_from(outcome.body_bytes.len()).unwrap_or(u64::MAX);
    state.cache.lock().insert(
        request_id.clone(),
        CachedResponse {
            bytes: Bytes::from(outcome.body_bytes),
            encoding: outcome.encoding,
            charset: outcome.charset,
        },
    );

    Ok(HttpResponseMeta {
        request_id,
        status: outcome.status,
        status_text: outcome.status_text,
        http_version: outcome.http_version,
        headers: outcome.headers,
        url: outcome.url,
        final_url: outcome.final_url,
        redirected: outcome.redirected,
        timing: outcome.timing,
        size: ResponseSize {
            body_bytes,
            headers_bytes: outcome.headers_bytes,
        },
        content_type: outcome.content_type,
        body: outcome.body,
        received_at: outcome.received_at,
    })
}

/// Sanitize response fields before they cross IPC or enter the shared cache.
fn redact_outcome(outcome: &mut ExchangeOutcome, redactor: &Redactor, preview_limit_bytes: usize) {
    let headers = std::mem::take(&mut outcome.headers);
    outcome.headers = redact_response_headers(headers, redactor).0;
    outcome.headers_bytes = reported_headers_bytes(&outcome.headers);
    outcome.url = redactor.redact(&outcome.url);
    outcome.final_url = redactor.redact(&outcome.final_url);
    outcome.status_text = redactor.redact(&outcome.status_text);
    outcome.content_type = outcome
        .content_type
        .take()
        .map(|value| redactor.redact(&value));
    if redactor.is_empty() {
        return;
    }

    match outcome.encoding {
        BodyEncoding::Utf8 => {
            let text = body::decode_text(outcome.charset, &outcome.body_bytes);
            let (redacted, changed) = redactor.redact_with_flag(&text);
            if !changed {
                return;
            }
            let bytes = redacted.into_bytes();
            let analysis = body::analyze_utf8(&bytes, preview_limit_bytes);
            outcome.body_bytes = bytes;
            outcome.encoding = analysis.encoding;
            outcome.charset = analysis.charset;
            outcome.body = analysis.preview;
        }
        BodyEncoding::Base64 => {
            let (redacted, changed) = redactor.redact_bytes(&outcome.body_bytes);
            if !changed {
                return;
            }
            let analysis = body::analyze(
                outcome.content_type.as_deref(),
                &redacted,
                preview_limit_bytes,
            );
            outcome.body_bytes = redacted;
            outcome.encoding = analysis.encoding;
            outcome.charset = analysis.charset;
            outcome.body = analysis.preview;
        }
    }
}

pub fn cancel(state: &AppState, request_id: &str) -> bool {
    let token = state.in_flight.lock().get(request_id).cloned();
    if let Some(token) = token {
        token.cancel();
        true
    } else {
        false
    }
}

pub fn response_chunk(
    state: &AppState,
    request_id: &str,
    offset: u64,
    length: u64,
) -> FerroResult<BodyChunk> {
    let length = length.min(MAX_CHUNK_BYTES);
    let mut cache = state.cache.lock();
    let Some(entry) = cache.get(request_id) else {
        return Err(not_found_response());
    };

    let total = u64::try_from(entry.bytes.len()).unwrap_or(u64::MAX);
    let start = usize::try_from(offset).unwrap_or(usize::MAX);
    let start = start.min(entry.bytes.len());
    let requested = usize::try_from(length).unwrap_or(usize::MAX);
    let end = start.saturating_add(requested).min(entry.bytes.len());
    let data = body::chunk_data(entry.encoding, entry.charset, &entry.bytes[start..end]);
    let end = u64::try_from(end).unwrap_or(u64::MAX);

    Ok(BodyChunk {
        request_id: request_id.to_owned(),
        offset,
        data,
        encoding: entry.encoding,
        eof: end >= total,
    })
}

pub async fn save_response(
    state: &AppState,
    request_id: &str,
    dest_path: &str,
) -> FerroResult<SavedResponse> {
    let bytes = {
        let mut cache = state.cache.lock();
        cache.get(request_id).map(|entry| entry.bytes.clone())
    };
    let Some(bytes) = bytes else {
        return Err(not_found_response());
    };

    let byte_count = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    tokio::fs::write(dest_path, &bytes).await.map_err(|error| {
        FerroError::new(ErrorCode::Io, "Failed to save the response")
            .with_detail(error.to_string())
            .with_path(dest_path)
    })?;

    Ok(SavedResponse {
        path: dest_path.to_owned(),
        bytes: byte_count,
    })
}

pub fn release(state: &AppState, request_id: &str) {
    let _ = state.cache.lock().remove(request_id);
    let token = state.in_flight.lock().remove(request_id);
    if let Some(token) = token {
        token.cancel();
    }
}

fn cancelled_error() -> FerroError {
    FerroError::new(ErrorCode::Cancelled, "Request cancelled")
}

fn not_found_response() -> FerroError {
    FerroError::new(ErrorCode::NotFound, "No cached response for this request")
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    use super::*;
    use crate::models::environment::EnvironmentValue;
    use crate::models::request::{
        AuthConfig, HttpMethod, KeyValuePair, RequestBody, RequestFile, RequestSettings,
    };
    use crate::models::response::{BodyEncoding, BodyKind};
    use crate::storage::Workspace;

    fn request_file(url: String) -> RequestFile {
        RequestFile {
            method: HttpMethod::Get,
            url,
            ..RequestFile::default()
        }
    }

    fn input(request_id: &str, url: String) -> SendRequestInput {
        SendRequestInput {
            request_id: request_id.to_owned(),
            request: request_file(url),
            environment_override: None,
        }
    }

    fn request_error(result: FerroResult<HttpResponseMeta>) -> FerroError {
        match result {
            Ok(meta) => panic!("expected an error, got status {}", meta.status),
            Err(error) => error,
        }
    }

    #[tokio::test]
    async fn sends_json_and_reports_metadata() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/json"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw("{\"ok\":true}", "application/json")
                    .insert_header("x-test", "yes")
                    .append_header("set-cookie", "a=1")
                    .append_header("set-cookie", "b=2"),
            )
            .mount(&server)
            .await;

        let state = AppState::new();
        let url = format!("{}/json", server.uri());
        let meta = send(&state, input("json-1", url.clone())).await.unwrap();

        assert_eq!(meta.request_id, "json-1");
        assert_eq!(meta.status, 200);
        assert_eq!(meta.status_text, "OK");
        assert!(meta.http_version.starts_with("HTTP/"));
        assert_eq!(meta.url, url);
        assert_eq!(meta.final_url, url);
        assert!(!meta.redirected);
        assert_eq!(meta.content_type.as_deref(), Some("application/json"));
        assert_eq!(meta.body.kind, BodyKind::Text);
        assert_eq!(meta.body.encoding, BodyEncoding::Utf8);
        assert_eq!(meta.body.preview, "{\"ok\":true}");
        assert!(!meta.body.preview_truncated);
        assert_eq!(meta.body.total_bytes, 11);
        assert_eq!(meta.size.body_bytes, 11);
        let reported_headers_bytes: u64 = meta
            .headers
            .iter()
            .map(|header| (header.name.len() + header.value.len()) as u64)
            .sum();
        assert_eq!(meta.size.headers_bytes, reported_headers_bytes);
        assert!(meta.size.headers_bytes > 0);
        assert!(meta.timing.total_ms >= meta.timing.ttfb_ms);
        assert!(meta.received_at > 0);

        let cookies: Vec<&str> = meta
            .headers
            .iter()
            .filter(|header| header.name.eq_ignore_ascii_case("set-cookie"))
            .map(|header| header.value.as_str())
            .collect();
        assert!(
            cookies.is_empty(),
            "set-cookie must not cross IPC: {cookies:?}"
        );
        let serialized = serde_json::to_string(&meta).unwrap();
        assert!(!serialized.to_ascii_lowercase().contains("set-cookie"));
        assert!(!serialized.contains("\"a=1\""));
        assert!(!serialized.contains("\"b=2\""));
        assert_eq!(state.clients.cookies.list().total, 2);
        assert_eq!(
            meta.headers
                .iter()
                .find(|header| header.name == "x-test")
                .map(|header| header.value.as_str()),
            Some("yes")
        );
    }

    #[tokio::test]
    async fn redacts_secrets_and_filters_set_cookie_from_ipc_and_cache() {
        let server = MockServer::start().await;
        let env_secret = "qa-env-secret-7c1e2a";
        let bearer_secret = "qa-bearer-secret-4a9d3b";
        let url_password = "qa-url-password-2f5e8c";
        let cookie_secret = "qa-cookie-secret-9d0b1e";
        let cookie_header = format!("session={cookie_secret}; Path=/");
        let bearer_header = format!("Bearer {bearer_secret}");
        let response_body = format!("env={env_secret} bearer={bearer_secret} url={url_password}");
        Mock::given(method("GET"))
            .and(path("/echo"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_string(response_body)
                    .insert_header("content-type", "text/plain; charset=utf-8")
                    .insert_header("x-echo-secret", env_secret)
                    .insert_header("x-echo-bearer", bearer_header.as_str())
                    .insert_header("set-cookie", cookie_header.as_str()),
            )
            .mount(&server)
            .await;

        let root = tempfile::tempdir().expect("workspace");
        let config = tempfile::tempdir().expect("config");
        let (workspace, _) = Workspace::open_with_config(root.path(), |_| {}, Some(config.path()))
            .expect("workspace");
        let store = workspace.environment_store().expect("store");
        store.create("dev").expect("create");
        let loaded = store.load("dev").expect("load");
        store
            .save(
                "dev",
                &[environment_value("baseUrl", &server.uri())],
                &[environment_value("apiSecret", env_secret)],
                &loaded.hash,
                None,
                false,
            )
            .expect("save");
        workspace
            .activate_environment(Some("dev"))
            .expect("activate");

        let state = AppState::new();
        *state.workspace.lock() = Some(workspace);

        let server_authority = server.uri().strip_prefix("http://").unwrap().to_owned();
        let mut file = request_file(format!(
            "http://url-user:{url_password}@{server_authority}/echo?token={{{{apiSecret}}}}"
        ));
        file.auth = AuthConfig::Bearer {
            token: bearer_secret.to_owned(),
        };
        let meta = send(
            &state,
            SendRequestInput {
                request_id: "redacted".to_owned(),
                request: file,
                environment_override: None,
            },
        )
        .await
        .expect("send");

        let secrets = [env_secret, bearer_secret, url_password, cookie_secret];
        let serialized = serde_json::to_string(&meta).unwrap();
        for secret in secrets {
            assert!(!serialized.contains(secret), "IPC payload leaked {secret}");
            assert!(!meta.body.preview.contains(secret));
            assert!(!meta.url.contains(secret));
            assert!(!meta.final_url.contains(secret));
        }
        assert!(!serialized.to_ascii_lowercase().contains("set-cookie"));
        assert!(!serialized.contains("session="));
        assert!(meta.body.preview.contains("[REDACTED]"));
        assert!(meta.url.contains("[REDACTED]"));
        assert!(meta.final_url.contains("[REDACTED]"));
        assert_eq!(meta.body.total_bytes, meta.size.body_bytes);

        let chunk = response_chunk(&state, "redacted", 0, 1024 * 1024).unwrap();
        for secret in secrets {
            assert!(!chunk.data.contains(secret), "chunk leaked {secret}");
        }
        assert!(chunk.data.contains("[REDACTED]"));
        assert!(chunk.eof);

        let path =
            std::env::temp_dir().join(format!("ferroapi-redacted-{}.txt", uuid::Uuid::now_v7()));
        let saved = save_response(&state, "redacted", &path.to_string_lossy())
            .await
            .expect("save");
        let written = tokio::fs::read(&path).await.unwrap();
        tokio::fs::remove_file(&path).await.unwrap();
        let text = String::from_utf8(written).unwrap();
        for secret in secrets {
            assert!(!text.contains(secret), "saved body leaked {secret}");
        }
        assert_eq!(saved.bytes, meta.size.body_bytes);

        let jar = state.clients.cookies.list();
        assert_eq!(jar.total, 1);
        let jar_debug = format!("{jar:?}");
        assert!(!jar_debug.contains(cookie_secret));
    }

    #[tokio::test]
    async fn redacts_legacy_text_and_binary_bodies_before_caching() {
        let server = MockServer::start().await;
        let secret = "qa-legacy-secret-6b2d4e";
        let legacy_text = format!("prefix {secret} suffix é");
        let legacy_bytes = encoding_rs::WINDOWS_1252
            .encode(&legacy_text)
            .0
            .into_owned();
        let binary_body = {
            let mut bytes = vec![0xFF, 0x00];
            bytes.extend_from_slice(secret.as_bytes());
            bytes.push(0xFE);
            bytes
        };
        let binary_clone = binary_body.clone();
        Mock::given(method("GET"))
            .and(path("/legacy"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_bytes(legacy_bytes)
                    .insert_header("content-type", "text/plain; charset=windows-1252"),
            )
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/binary"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_bytes(binary_clone)
                    .insert_header("content-type", "application/octet-stream"),
            )
            .mount(&server)
            .await;

        let root = tempfile::tempdir().expect("workspace");
        let config = tempfile::tempdir().expect("config");
        let (workspace, _) = Workspace::open_with_config(root.path(), |_| {}, Some(config.path()))
            .expect("workspace");
        let store = workspace.environment_store().expect("store");
        store.create("dev").expect("create");
        let loaded = store.load("dev").expect("load");
        store
            .save(
                "dev",
                &[environment_value("baseUrl", &server.uri())],
                &[environment_value("apiSecret", secret)],
                &loaded.hash,
                None,
                false,
            )
            .expect("save");
        workspace
            .activate_environment(Some("dev"))
            .expect("activate");

        let state = AppState::new();
        *state.workspace.lock() = Some(workspace);

        let legacy = send(
            &state,
            SendRequestInput {
                request_id: "legacy".to_owned(),
                request: request_file("{{baseUrl}}/legacy".to_owned()),
                environment_override: None,
            },
        )
        .await
        .expect("send legacy");
        assert_eq!(legacy.body.kind, BodyKind::Text);
        assert_eq!(legacy.body.preview, "prefix [REDACTED] suffix é");
        assert!(!legacy.body.preview.contains(secret));
        // The redacted preview and UTF-8 chunk both decode correctly.
        let legacy_chunk = response_chunk(&state, "legacy", 0, 1024).unwrap();
        assert_eq!(legacy_chunk.data, "prefix [REDACTED] suffix é");

        let binary = send(
            &state,
            SendRequestInput {
                request_id: "binary-redacted".to_owned(),
                request: request_file("{{baseUrl}}/binary".to_owned()),
                environment_override: None,
            },
        )
        .await
        .expect("send binary");
        assert_eq!(binary.body.kind, BodyKind::Binary);
        let decoded_preview = STANDARD
            .decode(&binary.body.preview)
            .expect("base64 preview");
        assert!(
            !decoded_preview
                .windows(secret.len())
                .any(|window| window == secret.as_bytes())
        );
        assert!(
            decoded_preview
                .windows(10)
                .any(|window| window == b"[REDACTED]")
        );
        let binary_chunk = response_chunk(&state, "binary-redacted", 0, 1024).unwrap();
        assert_eq!(binary_chunk.encoding, BodyEncoding::Base64);
        let decoded_chunk = STANDARD.decode(&binary_chunk.data).expect("base64 chunk");
        assert!(
            !decoded_chunk
                .windows(secret.len())
                .any(|window| window == secret.as_bytes())
        );
    }

    #[tokio::test]
    async fn reports_not_found_and_server_errors() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/missing"))
            .respond_with(ResponseTemplate::new(404).set_body_string("not here"))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/error"))
            .respond_with(ResponseTemplate::new(500).set_body_string("boom"))
            .mount(&server)
            .await;

        let state = AppState::new();
        let not_found = send(
            &state,
            input("status-404", format!("{}/missing", server.uri())),
        )
        .await
        .unwrap();
        assert_eq!(not_found.status, 404);
        assert_eq!(not_found.status_text, "Not Found");
        assert_eq!(not_found.body.preview, "not here");

        let server_error = send(
            &state,
            input("status-500", format!("{}/error", server.uri())),
        )
        .await
        .unwrap();
        assert_eq!(server_error.status, 500);
        assert_eq!(server_error.status_text, "Internal Server Error");
        assert_eq!(server_error.body.preview, "boom");
    }

    #[tokio::test]
    async fn follows_redirects_by_default_and_can_disable_them() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/redirect"))
            .respond_with(ResponseTemplate::new(302).insert_header("location", "/target"))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/target"))
            .respond_with(ResponseTemplate::new(200).set_body_string("landed"))
            .mount(&server)
            .await;

        let state = AppState::new();
        let redirect_url = format!("{}/redirect", server.uri());
        let followed = send(&state, input("redirect-follow", redirect_url.clone()))
            .await
            .unwrap();
        assert_eq!(followed.status, 200);
        assert_eq!(followed.body.preview, "landed");
        assert!(followed.redirected);
        assert_eq!(followed.url, redirect_url);
        assert!(followed.final_url.ends_with("/target"));

        let mut file = request_file(redirect_url.clone());
        file.settings = RequestSettings {
            timeout_ms: None,
            follow_redirects: Some(false),
        };
        let disabled = send(
            &state,
            SendRequestInput {
                request_id: "redirect-disabled".to_owned(),
                request: file,
                environment_override: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(disabled.status, 302);
        assert!(!disabled.redirected);
        assert_eq!(disabled.final_url, redirect_url);
    }

    #[tokio::test]
    async fn redirect_loops_are_reported_as_redirect_errors() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/loop"))
            .respond_with(ResponseTemplate::new(302).insert_header("location", "/loop"))
            .mount(&server)
            .await;

        let state = AppState::new();
        let error = request_error(
            send(
                &state,
                input("redirect-loop", format!("{}/loop", server.uri())),
            )
            .await,
        );
        assert_eq!(error.code, ErrorCode::Redirect);
        assert!(state.in_flight.lock().is_empty());
    }

    #[tokio::test]
    async fn per_request_timeout_is_enforced() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/slow"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_millis(500))
                    .set_body_string("slow"),
            )
            .mount(&server)
            .await;

        let state = AppState::new();
        let mut file = request_file(format!("{}/slow", server.uri()));
        file.settings = RequestSettings {
            timeout_ms: Some(50),
            follow_redirects: None,
        };
        let error = request_error(
            send(
                &state,
                SendRequestInput {
                    request_id: "timeout".to_owned(),
                    request: file,
                    environment_override: None,
                },
            )
            .await,
        );
        assert_eq!(error.code, ErrorCode::Timeout);
        assert!(state.in_flight.lock().is_empty());
    }

    #[tokio::test]
    async fn cancellation_stops_an_in_flight_request() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/delayed"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_secs(5))
                    .set_body_string("late"),
            )
            .mount(&server)
            .await;

        let state = Arc::new(AppState::new());
        let request_id = "cancel-me";
        let handle = tokio::spawn({
            let state = Arc::clone(&state);
            let input = input(request_id, format!("{}/delayed", server.uri()));
            async move { send(&state, input).await }
        });

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while !state.in_flight.lock().contains_key(request_id) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "request did not start in time"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(cancel(&state, request_id));
        let result = tokio::time::timeout(Duration::from_secs(2), handle)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(request_error(result).code, ErrorCode::Cancelled);
        assert!(state.in_flight.lock().is_empty());
        assert!(!cancel(&state, request_id));
    }

    #[tokio::test]
    async fn body_cap_is_enforced() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/large"))
            .respond_with(ResponseTemplate::new(200).set_body_string("0123456789abcdef"))
            .mount(&server)
            .await;

        let state = AppState::with_config(ExecutorConfig {
            max_body_bytes: 8,
            preview_limit_bytes: 4,
        });
        let error = request_error(
            send(
                &state,
                input("too-large", format!("{}/large", server.uri())),
            )
            .await,
        );
        assert_eq!(error.code, ErrorCode::ResponseTooLarge);
        assert!(state.in_flight.lock().is_empty());
    }

    #[tokio::test]
    async fn preview_is_bounded_by_the_executor_config() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/preview"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_string("hello world")
                    .insert_header("content-type", "text/plain"),
            )
            .mount(&server)
            .await;

        let state = AppState::with_config(ExecutorConfig {
            max_body_bytes: 1024,
            preview_limit_bytes: 4,
        });
        let meta = send(
            &state,
            input("preview", format!("{}/preview", server.uri())),
        )
        .await
        .unwrap();
        assert_eq!(meta.body.kind, BodyKind::Text);
        assert_eq!(meta.body.preview, "hell");
        assert!(meta.body.preview_truncated);
        assert_eq!(meta.body.total_bytes, 11);
    }

    #[tokio::test]
    async fn cached_body_chunks_can_be_read_saved_and_released() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/body"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_string("hello world")
                    .insert_header("content-type", "text/plain"),
            )
            .mount(&server)
            .await;

        let state = AppState::new();
        let request_id = "chunks";
        let meta = send(&state, input(request_id, format!("{}/body", server.uri())))
            .await
            .unwrap();
        assert_eq!(meta.body.total_bytes, 11);

        let first = response_chunk(&state, request_id, 0, 5).unwrap();
        assert_eq!(first.data, "hello");
        assert_eq!(first.encoding, BodyEncoding::Utf8);
        assert!(!first.eof);

        let second = response_chunk(&state, request_id, 6, 100).unwrap();
        assert_eq!(second.data, "world");
        assert!(second.eof);

        let past_end = response_chunk(&state, request_id, 11, 10).unwrap();
        assert_eq!(past_end.data, "");
        assert!(past_end.eof);

        let path =
            std::env::temp_dir().join(format!("ferroapi-response-{}.txt", uuid::Uuid::now_v7()));
        let path_string = path.to_string_lossy().into_owned();
        let saved = save_response(&state, request_id, &path_string)
            .await
            .unwrap();
        assert_eq!(saved.path, path_string);
        assert_eq!(saved.bytes, 11);
        let written = tokio::fs::read(&path).await.unwrap();
        assert_eq!(written, b"hello world");
        tokio::fs::remove_file(&path).await.unwrap();

        release(&state, request_id);
        let missing = response_chunk(&state, request_id, 0, 5).unwrap_err();
        assert_eq!(missing.code, ErrorCode::NotFound);
    }

    #[tokio::test]
    async fn binary_bodies_are_served_as_base64_chunks() {
        let server = MockServer::start().await;
        let body = vec![0xFF_u8, 0xFE, 0x01];
        Mock::given(method("GET"))
            .and(path("/binary"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_bytes(body.clone())
                    .insert_header("content-type", "application/octet-stream"),
            )
            .mount(&server)
            .await;

        let state = AppState::new();
        let request_id = "binary";
        let meta = send(
            &state,
            input(request_id, format!("{}/binary", server.uri())),
        )
        .await
        .unwrap();
        assert_eq!(meta.body.kind, BodyKind::Binary);
        assert_eq!(meta.body.encoding, BodyEncoding::Base64);
        assert_eq!(meta.body.preview, STANDARD.encode(&body));

        let chunk = response_chunk(&state, request_id, 0, 1024).unwrap();
        assert_eq!(chunk.encoding, BodyEncoding::Base64);
        assert_eq!(chunk.data, STANDARD.encode(&body));
        assert!(chunk.eof);
    }

    #[tokio::test]
    async fn connection_failures_are_reported_as_connect_errors() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let state = AppState::new();
        let error = request_error(
            send(
                &state,
                input("connect", format!("http://127.0.0.1:{port}/")),
            )
            .await,
        );
        assert_eq!(error.code, ErrorCode::Connect);
        assert!(state.in_flight.lock().is_empty());
    }

    #[tokio::test]
    async fn missing_responses_are_not_found() {
        let state = AppState::new();
        let error = response_chunk(&state, "missing", 0, 10).unwrap_err();
        assert_eq!(error.code, ErrorCode::NotFound);

        let save_error = save_response(&state, "missing", &std::env::temp_dir().to_string_lossy())
            .await
            .unwrap_err();
        assert_eq!(save_error.code, ErrorCode::NotFound);
    }

    #[tokio::test]
    async fn query_params_are_sent_on_the_wire() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/query"))
            .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
            .mount(&server)
            .await;

        let mut file = request_file(format!("{}/query?raw=a%20b", server.uri()));
        file.params = vec![KeyValuePair {
            key: "q".to_owned(),
            value: "c%20d".to_owned(),
            enabled: true,
        }];
        let state = AppState::new();
        let meta = send(
            &state,
            SendRequestInput {
                request_id: "query".to_owned(),
                request: file,
                environment_override: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(meta.status, 200);
        assert_eq!(
            meta.url,
            format!("{}/query?raw=a%20b&q=c%20d", server.uri())
        );
    }

    fn environment_value(key: &str, value: &str) -> EnvironmentValue {
        EnvironmentValue {
            key: key.to_owned(),
            value: value.to_owned(),
            enabled: true,
        }
    }

    #[tokio::test]
    async fn active_environment_resolves_url_and_secret_header() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/items"))
            .and(header("x-token", "secret-value"))
            .and(header("accept", "application/json"))
            .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
            .mount(&server)
            .await;

        let root = tempfile::tempdir().expect("workspace");
        let config = tempfile::tempdir().expect("config");
        let (workspace, _) = Workspace::open_with_config(root.path(), |_| {}, Some(config.path()))
            .expect("workspace");
        let store = workspace.environment_store().expect("store");
        store.create("dev").expect("create");
        let loaded = store.load("dev").expect("load");
        store
            .save(
                "dev",
                &[environment_value("baseUrl", &server.uri())],
                &[environment_value("token", "secret-value")],
                &loaded.hash,
                None,
                false,
            )
            .expect("save");
        workspace
            .activate_environment(Some("dev"))
            .expect("activate");

        let state = AppState::new();
        *state.workspace.lock() = Some(workspace);

        let mut file = request_file("{{baseUrl}}/items".to_owned());
        file.headers = vec![
            KeyValuePair {
                key: "X-Token".to_owned(),
                value: "{{token}}".to_owned(),
                enabled: true,
            },
            KeyValuePair {
                key: "Accept".to_owned(),
                value: "application/json".to_owned(),
                enabled: true,
            },
        ];
        let meta = send(
            &state,
            SendRequestInput {
                request_id: "active-environment".to_owned(),
                request: file,
                environment_override: None,
            },
        )
        .await
        .expect("send");
        assert_eq!(meta.status, 200);
        assert_eq!(meta.body.preview, "ok");
    }

    #[tokio::test]
    async fn missing_variables_fail_before_the_network() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&server)
            .await;
        let state = AppState::new();
        let error = request_error(
            send(
                &state,
                input(
                    "missing-variables",
                    format!("{}/{{{{b}}}}/{{{{a}}}}", server.uri()),
                ),
            )
            .await,
        );
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert_eq!(error.message, "Missing environment variables");
        assert_eq!(error.detail.as_deref(), Some("a, b"));
        let received = server.received_requests().await.unwrap_or_default();
        assert!(received.is_empty(), "the request must not reach the server");
    }

    #[tokio::test]
    async fn named_environment_overrides_the_active_one() {
        let active_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/active"))
            .respond_with(ResponseTemplate::new(200).set_body_string("active"))
            .mount(&active_server)
            .await;
        let override_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/override"))
            .respond_with(ResponseTemplate::new(200).set_body_string("override"))
            .mount(&override_server)
            .await;

        let root = tempfile::tempdir().expect("workspace");
        let config = tempfile::tempdir().expect("config");
        let (workspace, _) = Workspace::open_with_config(root.path(), |_| {}, Some(config.path()))
            .expect("workspace");
        let store = workspace.environment_store().expect("store");
        store.create("active").expect("create active");
        let active = store.load("active").expect("load active");
        store
            .save(
                "active",
                &[environment_value("baseUrl", &active_server.uri())],
                &[],
                &active.hash,
                None,
                false,
            )
            .expect("save active");
        store.create("override").expect("create override");
        let overridden = store.load("override").expect("load override");
        store
            .save(
                "override",
                &[environment_value("baseUrl", &override_server.uri())],
                &[],
                &overridden.hash,
                None,
                false,
            )
            .expect("save override");
        workspace
            .activate_environment(Some("active"))
            .expect("activate");

        let state = AppState::new();
        *state.workspace.lock() = Some(workspace);

        let meta = send(
            &state,
            SendRequestInput {
                request_id: "override".to_owned(),
                request: request_file("{{baseUrl}}/override".to_owned()),
                environment_override: Some("override".to_owned()),
            },
        )
        .await
        .expect("send");
        assert_eq!(meta.status, 200);
        assert_eq!(meta.body.preview, "override");

        let error = request_error(
            send(
                &state,
                SendRequestInput {
                    request_id: "missing-override".to_owned(),
                    request: request_file("{{baseUrl}}/override".to_owned()),
                    environment_override: Some("missing".to_owned()),
                },
            )
            .await,
        );
        assert_eq!(error.code, ErrorCode::NotFound);
    }

    #[tokio::test]
    async fn explicit_environment_without_a_workspace_is_not_found() {
        let state = AppState::new();
        let error = request_error(
            send(
                &state,
                SendRequestInput {
                    request_id: "scratch-override".to_owned(),
                    request: request_file("https://example.test/".to_owned()),
                    environment_override: Some("dev".to_owned()),
                },
            )
            .await,
        );
        assert_eq!(error.code, ErrorCode::NotFound);
    }

    #[tokio::test]
    async fn workspace_file_body_is_read_from_the_open_workspace() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/upload"))
            .respond_with(ResponseTemplate::new(200).set_body_string("uploaded"))
            .mount(&server)
            .await;

        let root = tempfile::tempdir().expect("workspace");
        std::fs::write(root.path().join("payload.bin"), b"\x00binary\xFF").expect("payload");
        let (workspace, _) =
            Workspace::open_with_config(root.path(), |_| {}, None).expect("workspace");
        let state = AppState::new();
        *state.workspace.lock() = Some(workspace);

        let mut file = request_file(format!("{}/upload", server.uri()));
        file.method = HttpMethod::Post;
        file.body = RequestBody::Binary {
            file_path: "payload.bin".to_owned(),
        };
        let meta = send(
            &state,
            SendRequestInput {
                request_id: "workspace-file".to_owned(),
                request: file,
                environment_override: None,
            },
        )
        .await
        .expect("send");
        assert_eq!(meta.status, 200);
        assert_eq!(meta.body.preview, "uploaded");
    }
}
