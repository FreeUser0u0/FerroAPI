//! Single-request HTTP execution shared by the desktop and headless surfaces.

use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use encoding_rs::Encoding;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::http::body::{self, BodyAnalysis};
use crate::http::client::{BuiltRequest, HttpClients, build_request};
use crate::models::request::RequestFile;
use crate::models::response::{BodyEncoding, ResponseBodyPreview, ResponseHeader, ResponseTiming};

/// Execution limits for one HTTP exchange.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ExchangeConfig {
    /// Largest response body accepted, in bytes.
    pub max_body_bytes: u64,
    /// Largest preview kept in memory, in bytes.
    pub preview_limit_bytes: usize,
    /// Optional hard cap for the whole exchange, independent of request settings.
    pub hard_timeout: Option<Duration>,
}

/// Result of one completed HTTP exchange.
#[derive(Debug)]
pub(crate) struct ExchangeOutcome {
    pub url: String,
    pub final_url: String,
    pub redirected: bool,
    pub status: u16,
    pub status_text: String,
    pub http_version: String,
    pub headers: Vec<ResponseHeader>,
    pub headers_bytes: u64,
    pub content_type: Option<String>,
    pub timing: ResponseTiming,
    pub body: ResponseBodyPreview,
    pub encoding: BodyEncoding,
    pub charset: &'static Encoding,
    pub body_bytes: Vec<u8>,
    pub received_at: u64,
}

/// Build, send and read one HTTP request.
///
/// The caller resolves templates first. Request-level timeout and redirect
/// settings come from the request file; `config` layers surface-specific
/// limits on top.
pub(crate) async fn execute(
    clients: &HttpClients,
    request: &RequestFile,
    workspace_root: Option<&Path>,
    config: ExchangeConfig,
) -> FerroResult<ExchangeOutcome> {
    match config.hard_timeout {
        Some(limit) => match tokio::time::timeout(
            limit,
            execute_inner(clients, request, workspace_root, config),
        )
        .await
        {
            Ok(result) => result,
            Err(_) => Err(FerroError::new(ErrorCode::Timeout, "Request timed out")),
        },
        None => execute_inner(clients, request, workspace_root, config).await,
    }
}

async fn execute_inner(
    clients: &HttpClients,
    request: &RequestFile,
    workspace_root: Option<&Path>,
    config: ExchangeConfig,
) -> FerroResult<ExchangeOutcome> {
    let started = Instant::now();
    let built = build_request(&clients.following, request, workspace_root).await?;
    let BuiltRequest {
        mut request,
        follow_redirects,
        ..
    } = built;
    // Building the reqwest request strips literal URL userinfo into a Basic
    // auth header, so `request.url()` is the URL actually sent.
    let sent_url = request.url().clone();
    if !request.headers().contains_key(reqwest::header::COOKIE)
        && let Some(cookie_header) = clients.cookies.cookie_header(&sent_url)
        && let Ok(value) = reqwest::header::HeaderValue::from_str(&cookie_header)
    {
        request.headers_mut().insert(reqwest::header::COOKIE, value);
    }
    let client = if follow_redirects {
        &clients.following
    } else {
        &clients.no_redirect
    };
    let mut response = client.execute(request).await.map_err(map_reqwest_error)?;
    let ttfb_ms = elapsed_ms(started);

    let status = response.status();
    let status_text = status.canonical_reason().unwrap_or_default().to_owned();
    let http_version = http_version_label(response.version());
    let response_url = response.url().clone();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let (headers, headers_bytes) = collect_headers(response.headers());
    let set_cookie_values: Vec<String> = response
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .map(str::to_owned)
        .collect();
    if !set_cookie_values.is_empty() {
        clients
            .cookies
            .store_response_headers(&response_url, set_cookie_values.iter().map(String::as_str));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(map_reqwest_error)? {
        let next_len = body.len().saturating_add(chunk.len());
        if u64::try_from(next_len).unwrap_or(u64::MAX) > config.max_body_bytes {
            return Err(
                FerroError::new(ErrorCode::ResponseTooLarge, "Response body is too large")
                    .with_detail(format!("Limit: {} bytes", config.max_body_bytes)),
            );
        }
        body.extend_from_slice(&chunk);
    }
    let total_ms = elapsed_ms(started);
    let received_at = now_millis();

    let BodyAnalysis {
        preview,
        encoding,
        charset,
    } = body::analyze(content_type.as_deref(), &body, config.preview_limit_bytes);

    Ok(ExchangeOutcome {
        url: sent_url.to_string(),
        final_url: response_url.to_string(),
        redirected: url_without_fragment(&response_url) != url_without_fragment(&sent_url),
        status: status.as_u16(),
        status_text,
        http_version,
        headers,
        headers_bytes,
        content_type,
        timing: ResponseTiming { ttfb_ms, total_ms },
        body: preview,
        encoding,
        charset,
        body_bytes: body,
        received_at,
    })
}

/// Fragments are never sent on the wire, so ignore them when comparing URLs.
fn url_without_fragment(url: &reqwest::Url) -> reqwest::Url {
    let mut stripped = url.clone();
    stripped.set_fragment(None);
    stripped
}

fn collect_headers(headers: &reqwest::header::HeaderMap) -> (Vec<ResponseHeader>, u64) {
    let mut bytes = 0_u64;
    let mut collected = Vec::with_capacity(headers.len());
    for (name, value) in headers {
        bytes = bytes.saturating_add(
            u64::try_from(name.as_str().len() + value.as_bytes().len()).unwrap_or(u64::MAX),
        );
        collected.push(ResponseHeader {
            name: name.as_str().to_owned(),
            value: String::from_utf8_lossy(value.as_bytes()).into_owned(),
        });
    }
    (collected, bytes)
}

fn http_version_label(version: reqwest::Version) -> String {
    match version {
        reqwest::Version::HTTP_09 => "HTTP/0.9".to_owned(),
        reqwest::Version::HTTP_10 => "HTTP/1.0".to_owned(),
        reqwest::Version::HTTP_11 => "HTTP/1.1".to_owned(),
        reqwest::Version::HTTP_2 => "HTTP/2".to_owned(),
        reqwest::Version::HTTP_3 => "HTTP/3".to_owned(),
        _ => format!("{version:?}"),
    }
}

pub(crate) fn map_reqwest_error(error: reqwest::Error) -> FerroError {
    let code = if error.is_timeout() {
        ErrorCode::Timeout
    } else if error.is_dns() {
        ErrorCode::Dns
    } else if error.is_redirect() {
        ErrorCode::Redirect
    } else if error.is_decode() || error.is_body() {
        ErrorCode::Decode
    } else if is_tls_error(&error) {
        ErrorCode::Tls
    } else if error.is_connect() {
        ErrorCode::Connect
    } else {
        ErrorCode::Request
    };
    let message = match code {
        ErrorCode::Timeout => "Request timed out",
        ErrorCode::Dns => "Could not resolve the host",
        ErrorCode::Redirect => "Redirect failed",
        ErrorCode::Decode => "Failed to decode the response body",
        ErrorCode::Tls => "TLS handshake failed",
        ErrorCode::Connect => "Could not connect to the server",
        _ => "Request failed",
    };
    FerroError::new(code, message).with_detail(error.without_url().to_string())
}

fn is_tls_error(error: &reqwest::Error) -> bool {
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(source) = current {
        if is_tls_message(&source.to_string()) {
            return true;
        }
        current = source.source();
    }
    false
}

fn is_tls_message(message: &str) -> bool {
    let message = message.to_ascii_lowercase();
    message.contains("tls")
        || message.contains("ssl")
        || message.contains("certificate")
        || message.contains("handshake")
        || message.contains("self-signed")
        || message.contains("unknown issuer")
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| {
            u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
        })
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    use super::*;
    use crate::models::request::{HttpMethod, RequestFile, RequestSettings};

    #[test]
    fn tls_messages_are_detected() {
        assert!(is_tls_message("certificate verify failed"));
        assert!(is_tls_message("TLS handshake failed"));
        assert!(is_tls_message("self-signed certificate in chain"));
        assert!(!is_tls_message("connection refused"));
    }

    fn request_file(url: String, timeout_ms: Option<u64>) -> RequestFile {
        RequestFile {
            method: HttpMethod::Get,
            url,
            settings: RequestSettings {
                timeout_ms,
                follow_redirects: None,
            },
            ..RequestFile::default()
        }
    }

    fn config(preview_limit_bytes: usize) -> ExchangeConfig {
        ExchangeConfig {
            max_body_bytes: 1024 * 1024,
            preview_limit_bytes,
            hard_timeout: None,
        }
    }

    #[tokio::test]
    async fn executes_a_request_and_collects_metadata() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/ok"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_raw("{\"ok\":true}", "application/json")
                    .insert_header("x-test", "yes"),
            )
            .mount(&server)
            .await;

        let clients = HttpClients::new();
        let outcome = execute(
            &clients,
            &request_file(format!("{}/ok", server.uri()), None),
            None,
            config(1024),
        )
        .await
        .expect("exchange");
        assert_eq!(outcome.status, 200);
        assert_eq!(outcome.status_text, "OK");
        assert_eq!(outcome.body.preview, "{\"ok\":true}");
        assert_eq!(outcome.body_bytes, b"{\"ok\":true}");
        assert_eq!(outcome.final_url, format!("{}/ok", server.uri()));
        assert!(!outcome.redirected);
    }

    #[tokio::test]
    async fn hard_timeout_caps_the_whole_exchange() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/slow"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_millis(500))
                    .set_body_string("late"),
            )
            .mount(&server)
            .await;

        let clients = HttpClients::new();
        let error = execute(
            &clients,
            &request_file(format!("{}/slow", server.uri()), Some(5_000)),
            None,
            ExchangeConfig {
                max_body_bytes: 1024,
                preview_limit_bytes: 1024,
                hard_timeout: Some(Duration::from_millis(40)),
            },
        )
        .await
        .expect_err("hard timeout must fire");
        assert_eq!(error.code, ErrorCode::Timeout);
        assert_eq!(error.message, "Request timed out");
    }

    #[tokio::test]
    async fn body_limit_reports_the_applied_cap() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/large"))
            .respond_with(ResponseTemplate::new(200).set_body_string("0123456789abcdef"))
            .mount(&server)
            .await;

        let clients = HttpClients::new();
        let error = execute(
            &clients,
            &request_file(format!("{}/large", server.uri()), None),
            None,
            ExchangeConfig {
                max_body_bytes: 8,
                preview_limit_bytes: 4,
                hard_timeout: None,
            },
        )
        .await
        .expect_err("body limit must fire");
        assert_eq!(error.code, ErrorCode::ResponseTooLarge);
        assert_eq!(error.detail.as_deref(), Some("Limit: 8 bytes"));
    }

    #[tokio::test]
    async fn url_userinfo_is_sent_as_basic_auth_without_a_false_redirect() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/echo"))
            .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
            .mount(&server)
            .await;

        let host = server
            .uri()
            .strip_prefix("http://")
            .expect("mock server URL uses http")
            .to_owned();
        let url = format!("http://url-user:url-pass@{host}/echo");
        let expected_authorization = format!("Basic {}", STANDARD.encode("url-user:url-pass"));
        let clients = HttpClients::new();

        let outcome = execute(
            &clients,
            &request_file(url.clone(), None),
            None,
            config(1024),
        )
        .await
        .expect("exchange");
        assert_eq!(outcome.status, 200);
        assert!(!outcome.redirected);
        assert_eq!(outcome.url, format!("{}/echo", server.uri()));
        assert_eq!(outcome.final_url, format!("{}/echo", server.uri()));

        // Redirects disabled still compares against the sent URL.
        let mut no_redirect = request_file(url, None);
        no_redirect.settings.follow_redirects = Some(false);
        let outcome = execute(&clients, &no_redirect, None, config(1024))
            .await
            .expect("exchange without redirects");
        assert_eq!(outcome.status, 200);
        assert!(!outcome.redirected);
        assert_eq!(outcome.url, format!("{}/echo", server.uri()));

        let received = server.received_requests().await.expect("requests");
        assert_eq!(received.len(), 2);
        for request in &received {
            assert_eq!(
                request
                    .headers
                    .get("authorization")
                    .and_then(|value| value.to_str().ok()),
                Some(expected_authorization.as_str())
            );
        }
    }

    #[tokio::test]
    async fn url_fragment_does_not_count_as_a_redirect() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/hello"))
            .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
            .mount(&server)
            .await;

        let clients = HttpClients::new();
        let url = format!("{}/hello#section", server.uri());
        let outcome = execute(
            &clients,
            &request_file(url.clone(), None),
            None,
            config(1024),
        )
        .await
        .expect("exchange");
        assert_eq!(outcome.status, 200);
        assert!(!outcome.redirected);
        assert_eq!(outcome.url, url);
        assert_eq!(outcome.final_url, format!("{}/hello", server.uri()));
    }

    #[tokio::test]
    async fn real_redirects_are_still_reported() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/start"))
            .respond_with(ResponseTemplate::new(302).insert_header("location", "/target"))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/target"))
            .respond_with(ResponseTemplate::new(200).set_body_string("landed"))
            .mount(&server)
            .await;

        let clients = HttpClients::new();
        let outcome = execute(
            &clients,
            &request_file(format!("{}/start", server.uri()), None),
            None,
            config(1024),
        )
        .await
        .expect("exchange");
        assert_eq!(outcome.status, 200);
        assert_eq!(outcome.body.preview, "landed");
        assert_eq!(outcome.url, format!("{}/start", server.uri()));
        assert_eq!(outcome.final_url, format!("{}/target", server.uri()));
        assert!(outcome.redirected);

        let host = server
            .uri()
            .strip_prefix("http://")
            .expect("mock server URL uses http")
            .to_owned();
        let outcome = execute(
            &clients,
            &request_file(format!("http://url-user:url-pass@{host}/start"), None),
            None,
            config(1024),
        )
        .await
        .expect("exchange with userinfo");
        assert!(outcome.redirected);
        assert_eq!(outcome.final_url, format!("{}/target", server.uri()));
    }

    #[tokio::test]
    async fn captures_set_cookies_and_replays_them_on_matching_requests() {
        use wiremock::matchers::header;

        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/login"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("set-cookie", "sid=top-secret; Path=/; HttpOnly"),
            )
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/me"))
            .and(header("cookie", "sid=top-secret"))
            .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
            .expect(1)
            .mount(&server)
            .await;

        let clients = HttpClients::new();
        let login = execute(
            &clients,
            &request_file(format!("{}/login", server.uri()), None),
            None,
            config(1024),
        )
        .await
        .expect("login exchange");
        assert_eq!(login.status, 200);
        assert!(
            login
                .headers
                .iter()
                .any(|h| h.name == "set-cookie" && h.value == "sid=top-secret; Path=/; HttpOnly"),
            "response headers stay untouched"
        );

        let me = execute(
            &clients,
            &request_file(format!("{}/me", server.uri()), None),
            None,
            config(1024),
        )
        .await
        .expect("me exchange");
        assert_eq!(me.status, 200);
        assert_eq!(me.body.preview, "ok");

        let list = clients.cookies.list();
        assert_eq!(list.total, 1);
        assert_eq!(list.cookies[0].value, "********");
    }

    #[tokio::test]
    async fn explicit_cookie_header_overrides_the_jar_and_disabled_headers_do_not() {
        use wiremock::matchers::header;

        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/login"))
            .respond_with(ResponseTemplate::new(200).insert_header("set-cookie", "sid=jar; Path=/"))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/manual"))
            .and(header("cookie", "manual=1"))
            .respond_with(ResponseTemplate::new(200).set_body_string("manual"))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/auto"))
            .and(header("cookie", "sid=jar"))
            .respond_with(ResponseTemplate::new(200).set_body_string("auto"))
            .expect(1)
            .mount(&server)
            .await;

        let clients = HttpClients::new();
        execute(
            &clients,
            &request_file(format!("{}/login", server.uri()), None),
            None,
            config(1024),
        )
        .await
        .expect("login exchange");

        let mut manual = request_file(format!("{}/manual", server.uri()), None);
        manual.headers = vec![crate::models::request::KeyValuePair {
            key: "Cookie".to_owned(),
            value: "manual=1".to_owned(),
            enabled: true,
        }];
        let outcome = execute(&clients, &manual, None, config(1024))
            .await
            .expect("manual cookie exchange");
        assert_eq!(outcome.body.preview, "manual");

        let mut disabled = request_file(format!("{}/auto", server.uri()), None);
        disabled.headers = vec![crate::models::request::KeyValuePair {
            key: "Cookie".to_owned(),
            value: "manual=2".to_owned(),
            enabled: false,
        }];
        let outcome = execute(&clients, &disabled, None, config(1024))
            .await
            .expect("jar cookie exchange");
        assert_eq!(outcome.body.preview, "auto");
    }

    #[tokio::test]
    async fn malformed_set_cookie_headers_are_ignored_safely() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/broken"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("set-cookie", "not-a-cookie")
                    .insert_header("set-cookie", "bad name=value; Path=/")
                    .insert_header("set-cookie", "sid=good; Path=/; Max-Age=60"),
            )
            .mount(&server)
            .await;

        let clients = HttpClients::new();
        let outcome = execute(
            &clients,
            &request_file(format!("{}/broken", server.uri()), None),
            None,
            config(1024),
        )
        .await
        .expect("exchange with malformed cookies");
        assert_eq!(outcome.status, 200);
        let list = clients.cookies.list();
        assert_eq!(list.total, 1);
        assert_eq!(list.cookies[0].name, "sid");
        assert_eq!(list.cookies[0].value, "********");
    }
}
