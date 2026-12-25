//! Sequential request runner that turns workspace files into reports.

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::http::body;
use crate::http::client::{HttpClients, apply_query_pairs, has_enabled_authorization_header};
use crate::http::execution::{ExchangeConfig, ExchangeOutcome, execute};
use crate::models::request::{
    ApiKeyLocation, AuthConfig, MultipartFieldKind, RequestBody, RequestFile, RequestTransport,
};
use crate::models::response::BodyEncoding;
use crate::storage::{io_error, request_display_name};
use crate::template::{ResolvedRequest, SecretHandling, resolve_request};

use super::environment::ResolvedEnvironment;
use super::redact::{
    Redactor, redact_response_headers, reported_headers_bytes, request_credentials,
};
use super::report::{
    ReportBody, ReportBodyKind, ReportError, ReportHeader, ReportSize, ReportTiming, RequestResult,
    RequestSummary, ResponseReport, RunReport, RunSummary,
};
use super::workspace::{WorkspaceContext, WorkspaceTarget};
use super::{HeadlessConfig, REPORT_SCHEMA_VERSION, RunOptions, SetupError};

/// Execute one request file or folder target.
///
/// Setup problems are returned as `Err(SetupError)`. Per-request problems
/// (load, parse, templates, unsupported transport, network, response limits and
/// HTTP status >= 400) are item failures inside the report.
pub async fn run_target(
    context: &WorkspaceContext,
    target: &str,
    options: &RunOptions,
) -> Result<RunReport, SetupError> {
    if options.limits.max_response_bytes == 0 {
        return Err(SetupError::new(FerroError::new(
            ErrorCode::InvalidInput,
            "The maximum response size must be greater than zero",
        )));
    }

    let environment = context
        .resolve_environment(options.env.as_deref(), &options.overrides)
        .map_err(SetupError::new)?;
    let resolved_target = context.resolve_target(target).map_err(SetupError::new)?;
    let paths = match &resolved_target {
        WorkspaceTarget::Request(path) => vec![path.clone()],
        WorkspaceTarget::Folder(folder) => {
            let paths = context
                .request_paths_in_folder(folder)
                .map_err(SetupError::new)?;
            if paths.is_empty() {
                let shown = if folder.is_empty() {
                    "."
                } else {
                    folder.as_str()
                };
                return Err(SetupError::new(
                    FerroError::new(
                        ErrorCode::NotFound,
                        "No requests were found in the target folder",
                    )
                    .with_path(shown),
                ));
            }
            paths
        }
    };

    let clients = HttpClients::new();
    let mut results = Vec::with_capacity(paths.len());
    let mut succeeded = 0_usize;
    let mut failed = 0_usize;
    for path in paths {
        let result = run_request(context, &clients, &path, &environment, &options.limits).await;
        if result.ok {
            succeeded += 1;
        } else {
            failed += 1;
        }
        let stop = options.fail_fast && !result.ok;
        results.push(result);
        if stop {
            break;
        }
    }

    let total = results.len();
    Ok(RunReport {
        schema_version: REPORT_SCHEMA_VERSION,
        ok: failed == 0,
        workspace: context.name().to_owned(),
        environment: environment.name.clone(),
        summary: RunSummary {
            total,
            succeeded,
            failed,
        },
        results,
    })
}

async fn run_request(
    context: &WorkspaceContext,
    clients: &HttpClients,
    path: &str,
    environment: &ResolvedEnvironment,
    limits: &HeadlessConfig,
) -> RequestResult {
    let fallback_name = name_from_path(path);
    let base_redactor = Redactor::new(&environment.secret_values);
    let loaded = match context.load_request(path) {
        Ok(loaded) => loaded,
        Err(error) => {
            return item_failure(path, Some(fallback_name), None, &error, &base_redactor);
        }
    };
    let name = Some(loaded.name.clone());
    let ResolvedRequest {
        request, missing, ..
    } = resolve_request(&loaded.request, &environment.values, SecretHandling::Actual);
    let redactor = {
        let mut secrets = environment.secret_values.clone();
        secrets.extend(request_credentials(&request));
        Redactor::new(secrets)
    };
    let summary = request_summary(&request, &redactor);

    if !missing.is_empty() {
        let mut names = missing;
        names.sort();
        let error = FerroError::new(ErrorCode::InvalidInput, "Missing environment variables")
            .with_detail(names.join(", "));
        return item_failure(path, name, Some(summary), &error, &redactor);
    }

    if let Some(label) = unsupported_transport_label(request.transport) {
        let error = FerroError::new(
            ErrorCode::InvalidInput,
            format!("{label} requests are not supported in headless runs"),
        )
        .with_path(path.to_owned());
        return item_failure(path, name, Some(summary), &error, &redactor);
    }

    if let Some(limit) = limits.max_attachment_bytes
        && let Err(error) = validate_attachments(context, &request, limit)
    {
        return item_failure(path, name, Some(summary), &error, &redactor);
    }

    let outcome = match execute(
        clients,
        &request,
        Some(context.root()),
        ExchangeConfig {
            max_body_bytes: limits.max_response_bytes,
            preview_limit_bytes: limits.preview_bytes,
            hard_timeout: limits.hard_duration,
        },
    )
    .await
    {
        Ok(outcome) => outcome,
        Err(error) => {
            return item_failure(path, name, Some(summary), &error, &redactor);
        }
    };

    let ok = outcome.status < 400;
    let response = response_report(outcome, &redactor, limits.preview_bytes);
    RequestResult {
        path: path.to_owned(),
        name,
        ok,
        request: Some(summary),
        response: Some(response),
        error: None,
    }
}

fn item_failure(
    path: &str,
    name: Option<String>,
    request: Option<RequestSummary>,
    error: &FerroError,
    redactor: &Redactor,
) -> RequestResult {
    RequestResult {
        path: path.to_owned(),
        name,
        ok: false,
        request,
        response: None,
        error: Some(redact_error(error, redactor)),
    }
}

fn redact_error(error: &FerroError, redactor: &Redactor) -> ReportError {
    let mut report = ReportError::from_ferro(error);
    report.message = redactor.redact(&report.message);
    report.detail = report.detail.as_deref().map(|text| redactor.redact(text));
    report.path = report.path.as_deref().map(|text| redactor.redact(text));
    report
}

fn response_report(
    outcome: ExchangeOutcome,
    redactor: &Redactor,
    preview_limit_bytes: usize,
) -> ResponseReport {
    let ExchangeOutcome {
        final_url,
        status,
        status_text,
        http_version,
        headers,
        content_type,
        timing,
        body: body_preview,
        encoding,
        charset,
        body_bytes,
        redirected,
        ..
    } = outcome;

    let mut redacted = false;
    let (final_url, changed) = redactor.redact_with_flag(&final_url);
    redacted |= changed;
    let (status_text, changed) = redactor.redact_with_flag(&status_text);
    redacted |= changed;

    let (headers, headers_changed) = redact_response_headers(headers, redactor);
    redacted |= headers_changed;
    let headers_bytes = reported_headers_bytes(&headers);
    let headers: Vec<ReportHeader> = headers
        .into_iter()
        .map(|header| ReportHeader {
            name: header.name,
            value: header.value,
        })
        .collect();

    let (content_type, changed) = match content_type {
        Some(value) => {
            let (redacted_value, changed) = redactor.redact_with_flag(&value);
            (Some(redacted_value), changed)
        }
        None => (None, false),
    };
    redacted |= changed;

    let total_bytes = body_preview.total_bytes;
    let mut preview = body_preview.preview;
    let mut body_kind = body_preview.kind;
    let mut encoding = encoding;
    let mut preview_truncated = body_preview.preview_truncated;
    if !redactor.is_empty() {
        match encoding {
            BodyEncoding::Utf8 => {
                let text = body::decode_text(charset, &body_bytes);
                let (redacted_text, changed) = redactor.redact_with_flag(&text);
                if changed {
                    let analysis =
                        body::analyze_utf8(redacted_text.as_bytes(), preview_limit_bytes);
                    preview = analysis.preview.preview;
                    body_kind = analysis.preview.kind;
                    encoding = analysis.preview.encoding;
                    preview_truncated = analysis.preview.preview_truncated;
                    redacted = true;
                }
            }
            BodyEncoding::Base64 => {
                let (redacted_bytes, changed) = redactor.redact_bytes(&body_bytes);
                if changed {
                    let (redacted_preview, truncated) =
                        body::binary_preview(&redacted_bytes, preview_limit_bytes);
                    preview = redacted_preview;
                    preview_truncated = truncated;
                    redacted = true;
                }
            }
        }
    }
    let body = ReportBody {
        kind: ReportBodyKind::from(body_kind),
        encoding,
        preview,
        preview_truncated,
        total_bytes,
    };

    ResponseReport {
        status,
        status_text,
        http_version,
        headers,
        final_url,
        redirected,
        timing: ReportTiming {
            ttfb_ms: timing.ttfb_ms,
            total_ms: timing.total_ms,
        },
        size: ReportSize {
            body_bytes: total_bytes,
            headers_bytes,
        },
        content_type,
        body,
        redacted,
    }
}

fn request_summary(request: &RequestFile, redactor: &Redactor) -> RequestSummary {
    let (url, _) = redactor.redact_with_flag(&display_url(request));
    RequestSummary {
        method: request.method,
        url,
    }
}

/// Build the request URL as it will be sent, without touching the network.
fn display_url(request: &RequestFile) -> String {
    let Ok(mut url) = url::Url::parse(request.url.trim()) else {
        return request.url.clone();
    };
    let mut pairs: Vec<(String, String)> = request
        .params
        .iter()
        .filter(|param| param.enabled)
        .map(|param| (param.key.clone(), param.value.clone()))
        .collect();
    if !has_enabled_authorization_header(&request.headers)
        && let AuthConfig::ApiKey {
            key,
            value,
            location: ApiKeyLocation::Query,
        } = &request.auth
    {
        pairs.push((key.clone(), value.clone()));
    }
    apply_query_pairs(&mut url, &pairs);
    url.to_string()
}

fn name_from_path(path: &str) -> String {
    let file_name = path.rsplit('/').next().unwrap_or(path);
    request_display_name(file_name)
}

fn unsupported_transport_label(transport: RequestTransport) -> Option<&'static str> {
    match transport {
        RequestTransport::Http => None,
        RequestTransport::WebSocket => Some("WebSocket"),
        RequestTransport::Sse => Some("SSE"),
    }
}

/// Validate enabled file attachments against the headless size limit.
///
/// Paths pass through the workspace guard and are inspected by metadata only,
/// so escapes, symlinks, missing entries, non-files and oversized files fail
/// before any file content is opened or a request is sent.
fn validate_attachments(
    context: &WorkspaceContext,
    request: &RequestFile,
    limit: u64,
) -> FerroResult<()> {
    match &request.body {
        RequestBody::Binary { file_path } => validate_attachment(context, file_path, limit),
        RequestBody::Multipart { fields } => {
            for field in fields
                .iter()
                .filter(|field| field.enabled && field.kind == MultipartFieldKind::File)
            {
                validate_attachment(
                    context,
                    field.file_path.as_deref().unwrap_or_default(),
                    limit,
                )?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn validate_attachment(context: &WorkspaceContext, file_path: &str, limit: u64) -> FerroResult<()> {
    if file_path.trim().is_empty() {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "Choose a file for the request body",
        ));
    }
    let resolved = context.files().guard().resolve_existing(file_path)?;
    let metadata = std::fs::metadata(&resolved)
        .map_err(|error| io_error("Failed to inspect the request body file", file_path, &error))?;
    if !metadata.is_file() {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "The request body file is not a regular file",
        )
        .with_path(file_path.to_owned()));
    }
    if metadata.len() > limit {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "The request attachment is too large",
        )
        .with_detail(format!("Limit: {limit} bytes"))
        .with_path(file_path.to_owned()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    use super::*;
    use crate::headless::environment::parse_variable_overrides;
    use crate::models::environment::EnvironmentValue;
    use crate::models::request::HttpMethod;
    use crate::storage::EnvironmentStore;

    fn create_workspace(name: &str) -> tempfile::TempDir {
        let directory = tempfile::tempdir().expect("workspace");
        let metadata_dir = directory.path().join(".ferroapi");
        std::fs::create_dir_all(&metadata_dir).expect("metadata dir");
        std::fs::write(
            metadata_dir.join("workspace.json"),
            format!(r#"{{"version":1,"name":"{name}"}}"#),
        )
        .expect("metadata");
        directory
    }

    fn write_request(root: &std::path::Path, relative: &str, contents: &str) {
        let path = root.join(relative);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("parent");
        }
        std::fs::write(path, contents).expect("request");
    }

    fn request_json(method: &str, url: &str, extra: serde_json::Value) -> String {
        let mut value = serde_json::json!({
            "version": 1,
            "method": method,
            "url": url,
        });
        if let (Some(target), Some(extra)) = (value.as_object_mut(), extra.as_object()) {
            for (key, item) in extra {
                target.insert(key.clone(), item.clone());
            }
        }
        value.to_string()
    }

    fn env_value(key: &str, value: &str, enabled: bool) -> EnvironmentValue {
        EnvironmentValue {
            key: key.to_owned(),
            value: value.to_owned(),
            enabled,
        }
    }

    fn save_environment(
        root: &std::path::Path,
        name: &str,
        public: &[EnvironmentValue],
        secrets: &[EnvironmentValue],
    ) {
        let store = EnvironmentStore::new(root).expect("store");
        store.create(name).expect("create environment");
        let loaded = store.load(name).expect("load environment");
        store
            .save(name, public, secrets, &loaded.hash, None, false)
            .expect("save environment");
    }

    fn options(env: Option<&str>) -> RunOptions {
        RunOptions {
            env: env.map(str::to_owned),
            ..RunOptions::default()
        }
    }

    #[tokio::test]
    async fn runs_folder_in_tree_order_and_continues_after_failures() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/ok"))
            .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/status"))
            .respond_with(ResponseTemplate::new(500).set_body_string("boom"))
            .mount(&server)
            .await;

        let closed_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let closed_port = closed_listener.local_addr().expect("addr").port();
        drop(closed_listener);

        let workspace = create_workspace("Order Workspace");
        let root = workspace.path();
        save_environment(
            root,
            "dev",
            &[env_value("baseUrl", &server.uri(), true)],
            &[env_value("token", "secret-token", true)],
        );
        write_request(
            root,
            "requests/a.ferro.json",
            &request_json(
                "GET",
                &format!("{}/status", server.uri()),
                serde_json::json!({}),
            ),
        );
        write_request(
            root,
            "requests/b.ferro.json",
            &request_json(
                "GET",
                &format!("{}/ok", server.uri()),
                serde_json::json!({}),
            ),
        );
        write_request(root, "requests/broken.ferro.json", "{ not json");
        write_request(
            root,
            "requests/missing-var.ferro.json",
            &request_json("GET", "{{baseUrl}}/{{missing}}", serde_json::json!({})),
        );
        write_request(
            root,
            "requests/unreachable.ferro.json",
            &request_json(
                "GET",
                &format!("http://127.0.0.1:{closed_port}/"),
                serde_json::json!({}),
            ),
        );
        write_request(
            root,
            "sub/c.ferro.json",
            &request_json(
                "GET",
                &format!("{}/ok", server.uri()),
                serde_json::json!({}),
            ),
        );

        let context = WorkspaceContext::open(root).expect("open");
        let report = run_target(&context, ".", &options(Some("dev")))
            .await
            .expect("run");
        assert_eq!(report.schema_version, 1);
        assert!(!report.ok);
        assert_eq!(report.workspace, "Order Workspace");
        assert_eq!(report.environment.as_deref(), Some("dev"));
        assert_eq!(report.summary.total, 6);
        assert_eq!(report.summary.succeeded, 2);
        assert_eq!(report.summary.failed, 4);

        let paths: Vec<&str> = report
            .results
            .iter()
            .map(|result| result.path.as_str())
            .collect();
        assert_eq!(
            paths,
            vec![
                "requests/a.ferro.json",
                "requests/b.ferro.json",
                "requests/broken.ferro.json",
                "requests/missing-var.ferro.json",
                "requests/unreachable.ferro.json",
                "sub/c.ferro.json",
            ]
        );

        let status_item = &report.results[0];
        assert!(!status_item.ok);
        let status_response = status_item.response.as_ref().expect("status response");
        assert_eq!(status_response.status, 500);
        assert_eq!(status_response.status_text, "Internal Server Error");
        assert_eq!(status_response.body.preview, "boom");
        assert!(status_item.error.is_none());

        let broken_item = &report.results[2];
        assert!(!broken_item.ok);
        assert!(broken_item.request.is_none());
        assert_eq!(
            broken_item.error.as_ref().expect("broken error").code,
            ErrorCode::Parse
        );
        assert_eq!(broken_item.name.as_deref(), Some("broken"));

        let missing_item = &report.results[3];
        assert!(!missing_item.ok);
        assert!(missing_item.request.is_some());
        let missing_error = missing_item.error.as_ref().expect("missing error");
        assert_eq!(missing_error.code, ErrorCode::InvalidInput);
        assert_eq!(missing_error.message, "Missing environment variables");
        assert_eq!(missing_error.detail.as_deref(), Some("missing"));

        let unreachable_item = &report.results[4];
        assert!(!unreachable_item.ok);
        assert_eq!(
            unreachable_item
                .error
                .as_ref()
                .expect("unreachable error")
                .code,
            ErrorCode::Connect
        );

        let received = server.received_requests().await.expect("requests");
        let ok_requests = received
            .iter()
            .filter(|request| request.url.path() == "/ok")
            .count();
        assert_eq!(ok_requests, 2);
        assert!(
            received
                .iter()
                .all(|request| request.url.path() != "/missing")
        );

        let json = serde_json::to_string(&report).expect("serialize");
        assert!(!json.contains("secret-token"));
    }

    #[tokio::test]
    async fn fail_fast_stops_scheduling_after_the_first_failure() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/status"))
            .respond_with(ResponseTemplate::new(503).set_body_string("busy"))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/ok"))
            .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
            .mount(&server)
            .await;

        let workspace = create_workspace("Fail Fast");
        let root = workspace.path();
        write_request(
            root,
            "a.ferro.json",
            &request_json(
                "GET",
                &format!("{}/status", server.uri()),
                serde_json::json!({}),
            ),
        );
        write_request(
            root,
            "b.ferro.json",
            &request_json(
                "GET",
                &format!("{}/ok", server.uri()),
                serde_json::json!({}),
            ),
        );

        let context = WorkspaceContext::open(root).expect("open");
        let mut run_options = options(None);
        run_options.fail_fast = true;
        let report = run_target(&context, ".", &run_options).await.expect("run");
        assert!(!report.ok);
        assert_eq!(report.results.len(), 1);
        assert_eq!(report.results[0].path, "a.ferro.json");
        assert_eq!(report.summary.total, 1);
        assert_eq!(report.summary.succeeded, 0);
        assert_eq!(report.summary.failed, 1);

        let received = server.received_requests().await.expect("requests");
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].url.path(), "/status");
    }

    #[tokio::test]
    async fn all_successful_run_uses_tracked_default_environment() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/ok"))
            .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
            .mount(&server)
            .await;

        let workspace = create_workspace("Default Env");
        let root = workspace.path();
        let metadata =
            std::fs::read_to_string(root.join(".ferroapi/workspace.json")).expect("read");
        let metadata = metadata.replace(
            r#""name":"Default Env""#,
            r#""name":"Default Env","defaultEnvironment":"dev""#,
        );
        std::fs::write(root.join(".ferroapi/workspace.json"), metadata).expect("write metadata");
        save_environment(
            root,
            "dev",
            &[env_value("baseUrl", &server.uri(), true)],
            &[env_value("token", "secret-token", true)],
        );
        write_request(
            root,
            "req.ferro.json",
            &request_json("GET", "{{baseUrl}}/ok", serde_json::json!({})),
        );

        let context = WorkspaceContext::open(root).expect("open");
        let report = run_target(&context, "req.ferro.json", &options(None))
            .await
            .expect("run");
        assert!(report.ok);
        assert_eq!(report.environment.as_deref(), Some("dev"));
        assert_eq!(report.summary.total, 1);
        assert_eq!(report.summary.succeeded, 1);
        assert_eq!(report.summary.failed, 0);
        let result = &report.results[0];
        assert!(result.ok);
        let response = result.response.as_ref().expect("response");
        assert_eq!(response.status, 200);
        assert_eq!(response.body.preview, "ok");
        assert!(result.error.is_none());
    }

    #[tokio::test]
    async fn unsupported_transports_fail_as_items_and_continue() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/ok"))
            .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
            .mount(&server)
            .await;

        let workspace = create_workspace("Transports");
        let root = workspace.path();
        write_request(
            root,
            "a-sse.ferro.json",
            &request_json(
                "GET",
                &format!("{}/never", server.uri()),
                serde_json::json!({"transport": "sse"}),
            ),
        );
        write_request(
            root,
            "b-ws.ferro.json",
            &request_json(
                "GET",
                "ws://example.test/socket",
                serde_json::json!({"transport": "websocket"}),
            ),
        );
        write_request(
            root,
            "c-ok.ferro.json",
            &request_json(
                "GET",
                &format!("{}/ok", server.uri()),
                serde_json::json!({}),
            ),
        );

        let context = WorkspaceContext::open(root).expect("open");
        let report = run_target(&context, ".", &options(None))
            .await
            .expect("run");
        assert_eq!(report.results.len(), 3);
        let sse_error = report.results[0].error.as_ref().expect("sse error");
        assert_eq!(sse_error.code, ErrorCode::InvalidInput);
        assert!(sse_error.message.contains("SSE"));
        assert!(report.results[0].response.is_none());
        assert!(report.results[0].request.is_some());
        let ws_error = report.results[1].error.as_ref().expect("ws error");
        assert_eq!(ws_error.code, ErrorCode::InvalidInput);
        assert!(ws_error.message.contains("WebSocket"));
        assert!(report.results[2].ok);
        assert_eq!(report.summary.succeeded, 1);
        assert_eq!(report.summary.failed, 2);

        let received = server.received_requests().await.expect("requests");
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].url.path(), "/ok");
    }

    #[tokio::test]
    async fn response_limits_and_preview_bounds_are_applied() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/large"))
            .respond_with(ResponseTemplate::new(200).set_body_string("x".repeat(64)))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/text"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_string("hello world")
                    .insert_header("content-type", "text/plain"),
            )
            .mount(&server)
            .await;

        let workspace = create_workspace("Limits");
        let root = workspace.path();
        write_request(
            root,
            "a-large.ferro.json",
            &request_json(
                "GET",
                &format!("{}/large", server.uri()),
                serde_json::json!({}),
            ),
        );
        write_request(
            root,
            "b-text.ferro.json",
            &request_json(
                "GET",
                &format!("{}/text", server.uri()),
                serde_json::json!({}),
            ),
        );

        let context = WorkspaceContext::open(root).expect("open");
        let mut run_options = options(None);
        run_options.limits = HeadlessConfig {
            max_response_bytes: 32,
            preview_bytes: 4,
            hard_duration: None,
            max_attachment_bytes: None,
        };
        let report = run_target(&context, ".", &run_options).await.expect("run");
        let large_error = report.results[0].error.as_ref().expect("large error");
        assert_eq!(large_error.code, ErrorCode::ResponseTooLarge);
        assert_eq!(large_error.detail.as_deref(), Some("Limit: 32 bytes"));

        let preview = report.results[1]
            .response
            .as_ref()
            .expect("preview response");
        assert_eq!(preview.body.kind, ReportBodyKind::Text);
        assert_eq!(preview.body.preview, "hell");
        assert!(preview.body.preview_truncated);
        assert_eq!(preview.body.total_bytes, 11);
        assert_eq!(preview.size.body_bytes, 11);
    }

    #[tokio::test]
    async fn binary_attachment_within_limit_is_sent() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/upload"))
            .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
            .mount(&server)
            .await;

        let workspace = create_workspace("Attachments");
        let root = workspace.path();
        let payload: &[u8] = b"hello attachment";
        std::fs::write(root.join("payload.bin"), payload).expect("payload");
        write_request(
            root,
            "upload.ferro.json",
            &request_json(
                "POST",
                &format!("{}/upload", server.uri()),
                serde_json::json!({
                    "body": {"type": "binary", "filePath": "payload.bin"}
                }),
            ),
        );

        let context = WorkspaceContext::open(root).expect("open");
        let mut run_options = options(None);
        run_options.limits.max_attachment_bytes = Some(payload.len() as u64);
        let report = run_target(&context, "upload.ferro.json", &run_options)
            .await
            .expect("run");
        assert!(report.ok);
        assert_eq!(report.summary.succeeded, 1);

        let received = server.received_requests().await.expect("requests");
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].url.path(), "/upload");
        assert_eq!(received[0].body.as_slice(), payload);
    }

    #[tokio::test]
    async fn over_limit_attachment_is_rejected_before_network() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/upload"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&server)
            .await;

        let workspace = create_workspace("Attachment Limit");
        let root = workspace.path();
        std::fs::write(root.join("payload.bin"), [b'x'; 32]).expect("payload");
        write_request(
            root,
            "upload.ferro.json",
            &request_json(
                "POST",
                &format!("{}/upload", server.uri()),
                serde_json::json!({
                    "body": {"type": "binary", "filePath": "payload.bin"}
                }),
            ),
        );

        let context = WorkspaceContext::open(root).expect("open");
        let mut run_options = options(None);
        run_options.limits.max_attachment_bytes = Some(16);
        let report = run_target(&context, "upload.ferro.json", &run_options)
            .await
            .expect("run");
        assert!(!report.ok);
        assert_eq!(report.summary.failed, 1);
        let item = &report.results[0];
        assert!(item.response.is_none());
        let error = item.error.as_ref().expect("limit error");
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert!(error.message.contains("too large"));
        assert_eq!(error.detail.as_deref(), Some("Limit: 16 bytes"));
        assert_eq!(error.path.as_deref(), Some("payload.bin"));

        let received = server.received_requests().await.expect("requests");
        assert!(received.is_empty(), "oversized request must not be sent");
    }

    #[tokio::test]
    async fn disabled_multipart_file_field_is_not_checked() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/form"))
            .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
            .mount(&server)
            .await;

        let workspace = create_workspace("Multipart");
        let root = workspace.path();
        write_request(
            root,
            "form.ferro.json",
            &request_json(
                "POST",
                &format!("{}/form", server.uri()),
                serde_json::json!({
                    "body": {
                        "type": "multipart",
                        "fields": [
                            {
                                "key": "attachment",
                                "value": "",
                                "enabled": false,
                                "kind": "file",
                                "filePath": "missing.bin"
                            },
                            {
                                "key": "name",
                                "value": "ferro",
                                "enabled": true,
                                "kind": "text"
                            }
                        ]
                    }
                }),
            ),
        );

        let context = WorkspaceContext::open(root).expect("open");
        let mut run_options = options(None);
        run_options.limits.max_attachment_bytes = Some(1);
        let report = run_target(&context, "form.ferro.json", &run_options)
            .await
            .expect("run");
        assert!(report.ok);
        assert_eq!(report.summary.succeeded, 1);

        let received = server.received_requests().await.expect("requests");
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].url.path(), "/form");
    }

    #[tokio::test]
    async fn attachment_paths_are_validated_before_network() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&server)
            .await;

        let workspace = create_workspace("Attachment Paths");
        let root = workspace.path();
        std::fs::create_dir_all(root.join("folder")).expect("folder");
        let cases = [
            (
                "a-empty.ferro.json",
                serde_json::json!({"body": {"type": "binary", "filePath": ""}}),
                ErrorCode::InvalidInput,
            ),
            (
                "b-missing-field.ferro.json",
                serde_json::json!({
                    "body": {
                        "type": "multipart",
                        "fields": [{
                            "key": "attachment",
                            "value": "",
                            "enabled": true,
                            "kind": "file"
                        }]
                    }
                }),
                ErrorCode::InvalidInput,
            ),
            (
                "c-missing-file.ferro.json",
                serde_json::json!({
                    "body": {"type": "binary", "filePath": "missing.bin"}
                }),
                ErrorCode::NotFound,
            ),
            (
                "d-directory.ferro.json",
                serde_json::json!({
                    "body": {"type": "binary", "filePath": "folder"}
                }),
                ErrorCode::InvalidInput,
            ),
            (
                "e-escape.ferro.json",
                serde_json::json!({
                    "body": {"type": "binary", "filePath": "../outside.bin"}
                }),
                ErrorCode::PathNotAllowed,
            ),
        ];
        for (name, extra, _) in &cases {
            write_request(
                root,
                name,
                &request_json("POST", &format!("{}/never", server.uri()), (*extra).clone()),
            );
        }

        let context = WorkspaceContext::open(root).expect("open");
        let mut run_options = options(None);
        run_options.limits.max_attachment_bytes = Some(1024);
        let report = run_target(&context, ".", &run_options).await.expect("run");
        assert_eq!(report.results.len(), cases.len());
        for (result, (name, _, expected_code)) in report.results.iter().zip(cases.iter()) {
            assert!(!result.ok, "{name} must fail");
            assert!(result.response.is_none(), "{name} must not get a response");
            let error = result.error.as_ref().expect("attachment error");
            assert_eq!(error.code, *expected_code, "{name}");
        }

        let received = server.received_requests().await.expect("requests");
        assert!(
            received.is_empty(),
            "invalid attachment requests must not be sent"
        );
    }

    #[tokio::test]
    async fn hard_duration_and_request_timeout_are_enforced() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/slow"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_millis(300))
                    .set_body_string("late"),
            )
            .mount(&server)
            .await;

        let workspace = create_workspace("Timeouts");
        let root = workspace.path();
        write_request(
            root,
            "hard.ferro.json",
            &request_json(
                "GET",
                &format!("{}/slow", server.uri()),
                serde_json::json!({"settings": {"timeoutMs": 5000}}),
            ),
        );
        write_request(
            root,
            "request.ferro.json",
            &request_json(
                "GET",
                &format!("{}/slow", server.uri()),
                serde_json::json!({"settings": {"timeoutMs": 40}}),
            ),
        );

        let context = WorkspaceContext::open(root).expect("open");
        let mut run_options = options(None);
        run_options.limits.hard_duration = Some(Duration::from_millis(50));
        let report = run_target(&context, "hard.ferro.json", &run_options)
            .await
            .expect("hard timeout run");
        assert_eq!(
            report.results[0].error.as_ref().expect("hard timeout").code,
            ErrorCode::Timeout
        );

        let report = run_target(&context, "request.ferro.json", &options(None))
            .await
            .expect("request timeout run");
        let error = report.results[0].error.as_ref().expect("request timeout");
        assert_eq!(error.code, ErrorCode::Timeout);
        assert_eq!(error.message, "Request timed out");
    }

    #[tokio::test]
    async fn redacts_secrets_and_request_credentials_from_reports() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/echo"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_string("s3cr3t-token bearer-literal")
                    .insert_header("content-type", "text/plain")
                    .insert_header("x-echo", "s3cr3t-token")
                    .insert_header("x-auth-echo", "Bearer bearer-literal"),
            )
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/echo2"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_string("api-literal")
                    .insert_header("x-api-echo", "api-literal"),
            )
            .mount(&server)
            .await;

        let workspace = create_workspace("Secrets");
        let root = workspace.path();
        save_environment(
            root,
            "dev",
            &[env_value("baseUrl", &server.uri(), true)],
            &[env_value("token", "s3cr3t-token", true)],
        );
        write_request(
            root,
            "requests/a-secret.ferro.json",
            &request_json(
                "GET",
                "{{baseUrl}}/echo?key={{token}}",
                serde_json::json!({"auth": {"type": "bearer", "token": "bearer-literal"}}),
            ),
        );
        write_request(
            root,
            "requests/b-api.ferro.json",
            &request_json(
                "GET",
                "{{baseUrl}}/echo2",
                serde_json::json!({
                    "auth": {
                        "type": "apiKey",
                        "key": "api_key",
                        "value": "api-literal",
                        "in": "query"
                    }
                }),
            ),
        );

        let context = WorkspaceContext::open(root).expect("open");
        let report = run_target(&context, "requests", &options(Some("dev")))
            .await
            .expect("run");
        assert_eq!(report.results.len(), 2);

        let secret_item = &report.results[0];
        let secret_response = secret_item.response.as_ref().expect("response");
        assert!(secret_response.redacted);
        assert!(secret_response.final_url.contains("[REDACTED]"));
        assert!(!secret_response.final_url.contains("s3cr3t-token"));
        assert_eq!(secret_response.body.preview, "[REDACTED] [REDACTED]");
        let echo_header = secret_response
            .headers
            .iter()
            .find(|header| header.name == "x-echo")
            .expect("x-echo header");
        assert_eq!(echo_header.value, "[REDACTED]");
        let auth_echo = secret_response
            .headers
            .iter()
            .find(|header| header.name == "x-auth-echo")
            .expect("x-auth-echo header");
        assert_eq!(auth_echo.value, "Bearer [REDACTED]");
        assert!(
            secret_item
                .request
                .as_ref()
                .expect("summary")
                .url
                .contains("[REDACTED]")
        );

        let api_response = report.results[1].response.as_ref().expect("api response");
        assert!(api_response.redacted);
        assert!(api_response.final_url.contains("api_key=[REDACTED]"));
        assert_eq!(api_response.body.preview, "[REDACTED]");

        let json = serde_json::to_string(&report).expect("serialize");
        assert!(!json.contains("s3cr3t-token"));
        assert!(!json.contains("bearer-literal"));
        assert!(!json.contains("api-literal"));
        assert!(json.contains("[REDACTED]"));

        let value = serde_json::to_value(&report).expect("value");
        let request_object = value["results"][0]["request"]
            .as_object()
            .expect("request summary object");
        assert!(request_object.get("headers").is_none());
        assert!(request_object.get("auth").is_none());
    }

    #[tokio::test]
    async fn override_of_a_secret_variable_is_redacted() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/override"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_string("override-secret")
                    .insert_header("x-echo", "override-secret"),
            )
            .mount(&server)
            .await;

        let workspace = create_workspace("Override Secrets");
        let root = workspace.path();
        save_environment(
            root,
            "dev",
            &[env_value("baseUrl", &server.uri(), true)],
            &[env_value("token", "env-secret", true)],
        );
        write_request(
            root,
            "req.ferro.json",
            &request_json(
                "GET",
                "{{baseUrl}}/override?key={{token}}",
                serde_json::json!({}),
            ),
        );

        let context = WorkspaceContext::open(root).expect("open");
        let mut run_options = options(Some("dev"));
        run_options.overrides =
            parse_variable_overrides(&["token=override-secret".to_owned()]).expect("overrides");
        let report = run_target(&context, "req.ferro.json", &run_options)
            .await
            .expect("run");
        let response = report.results[0].response.as_ref().expect("response");
        assert!(response.redacted);
        assert!(response.final_url.contains("[REDACTED]"));
        assert_eq!(response.body.preview, "[REDACTED]");
        let json = serde_json::to_string(&report).expect("serialize");
        assert!(!json.contains("override-secret"));
        assert!(!json.contains("env-secret"));
    }

    #[tokio::test]
    async fn strips_cookie_headers_and_redacts_binary_previews() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/cookies"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_string("clean body")
                    .insert_header("content-type", "text/plain")
                    .insert_header("set-cookie", "sid=FAKE_COOKIE; HttpOnly")
                    .insert_header("set-cookie2", "legacy=FAKE_COOKIE2")
                    .insert_header("x-safe", "visible"),
            )
            .mount(&server)
            .await;
        let mut binary = vec![0x00, 0xFF];
        binary.extend_from_slice(b"s3cr3t-token");
        binary.push(0x01);
        Mock::given(method("GET"))
            .and(path("/binary"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_bytes(binary.clone())
                    .insert_header("content-type", "application/octet-stream"),
            )
            .mount(&server)
            .await;

        let workspace = create_workspace("Cookies Binary");
        let root = workspace.path();
        save_environment(
            root,
            "dev",
            &[env_value("baseUrl", &server.uri(), true)],
            &[env_value("token", "s3cr3t-token", true)],
        );
        write_request(
            root,
            "cookies.ferro.json",
            &request_json("GET", "{{baseUrl}}/cookies", serde_json::json!({})),
        );
        write_request(
            root,
            "binary.ferro.json",
            &request_json("GET", "{{baseUrl}}/binary", serde_json::json!({})),
        );

        let context = WorkspaceContext::open(root).expect("open");
        let report = run_target(&context, ".", &options(Some("dev")))
            .await
            .expect("run");
        assert_eq!(report.results.len(), 2);

        let cookies = report
            .results
            .iter()
            .find(|result| result.path == "cookies.ferro.json")
            .and_then(|result| result.response.as_ref())
            .expect("cookies response");
        assert!(cookies.redacted);
        assert!(
            cookies
                .headers
                .iter()
                .all(|header| !header.name.eq_ignore_ascii_case("set-cookie")
                    && !header.name.eq_ignore_ascii_case("set-cookie2"))
        );
        assert!(cookies.headers.iter().any(|header| header.name == "x-safe"));
        assert_eq!(cookies.body.preview, "clean body");

        let binary_response = report
            .results
            .iter()
            .find(|result| result.path == "binary.ferro.json")
            .and_then(|result| result.response.as_ref())
            .expect("binary response");
        assert!(binary_response.redacted);
        assert_eq!(binary_response.body.encoding, BodyEncoding::Base64);
        assert!(!binary_response.body.preview_truncated);
        assert_eq!(binary_response.body.total_bytes, binary.len() as u64);
        let preview_bytes = STANDARD
            .decode(&binary_response.body.preview)
            .expect("base64 preview");
        assert!(
            !preview_bytes
                .windows(b"s3cr3t-token".len())
                .any(|window| window == b"s3cr3t-token")
        );
        assert!(
            preview_bytes
                .windows(b"[REDACTED]".len())
                .any(|window| window == b"[REDACTED]")
        );
        assert_eq!(preview_bytes.first(), Some(&0x00));
        assert_eq!(preview_bytes.last(), Some(&0x01));

        let json = serde_json::to_string(&report).expect("serialize");
        assert!(!json.contains("FAKE_COOKIE"));
        assert!(!json.contains("s3cr3t-token"));
        assert!(!json.to_ascii_lowercase().contains("set-cookie"));
    }

    #[test]
    fn error_fields_are_redacted() {
        let error = FerroError::new(ErrorCode::InvalidInput, "Failed with super-secret")
            .with_detail("token super-secret in detail")
            .with_path("super-secret/file.ferro.json");
        let redactor = Redactor::new(["super-secret"]);
        let redacted = redact_error(&error, &redactor);
        assert_eq!(redacted.message, "Failed with [REDACTED]");
        assert_eq!(
            redacted.detail.as_deref(),
            Some("token [REDACTED] in detail")
        );
        assert_eq!(redacted.path.as_deref(), Some("[REDACTED]/file.ferro.json"));
    }

    #[tokio::test]
    async fn setup_errors_are_returned_as_setup_errors() {
        let workspace = create_workspace("Setup Errors");
        let root = workspace.path();
        write_request(
            root,
            "req.ferro.json",
            &request_json("GET", "https://example.test/", serde_json::json!({})),
        );
        std::fs::create_dir_all(root.join("empty")).expect("empty folder");
        std::fs::write(root.join("notes.txt"), b"notes").expect("notes");
        let context = WorkspaceContext::open(root).expect("open");

        let missing_env = run_target(&context, "req.ferro.json", &options(Some("missing")))
            .await
            .expect_err("missing env");
        assert_eq!(missing_env.error().code, ErrorCode::NotFound);

        let escape = run_target(&context, "../escape.ferro.json", &options(None))
            .await
            .expect_err("escape target");
        assert_eq!(escape.error().code, ErrorCode::PathNotAllowed);

        let missing_target = run_target(&context, "missing.ferro.json", &options(None))
            .await
            .expect_err("missing target");
        assert_eq!(missing_target.error().code, ErrorCode::NotFound);

        let non_request = run_target(&context, "notes.txt", &options(None))
            .await
            .expect_err("non request target");
        assert_eq!(non_request.error().code, ErrorCode::PathNotAllowed);

        let empty_folder = run_target(&context, "empty", &options(None))
            .await
            .expect_err("empty folder");
        assert_eq!(empty_folder.error().code, ErrorCode::NotFound);
        assert!(
            empty_folder
                .error()
                .message
                .to_lowercase()
                .contains("no requests")
        );

        let mut zero_limit = options(None);
        zero_limit.limits.max_response_bytes = 0;
        let zero = run_target(&context, "req.ferro.json", &zero_limit)
            .await
            .expect_err("zero limit");
        assert_eq!(zero.error().code, ErrorCode::InvalidInput);
    }

    #[tokio::test]
    async fn invalid_environment_files_are_setup_errors() {
        let workspace = create_workspace("Bad Env");
        let root = workspace.path();
        let environments = root.join(".ferroapi/environments");
        std::fs::create_dir_all(&environments).expect("environments dir");
        std::fs::write(environments.join("dev.json"), "{ invalid").expect("bad env");
        write_request(
            root,
            "req.ferro.json",
            &request_json("GET", "https://example.test/", serde_json::json!({})),
        );
        let context = WorkspaceContext::open(root).expect("open");
        let error = run_target(&context, "req.ferro.json", &options(Some("dev")))
            .await
            .expect_err("invalid env");
        assert_eq!(error.error().code, ErrorCode::Parse);
    }

    #[test]
    fn summary_and_result_types_are_deserialisable() {
        let report = RunReport {
            schema_version: 1,
            ok: true,
            workspace: "W".to_owned(),
            environment: None,
            summary: RunSummary {
                total: 0,
                succeeded: 0,
                failed: 0,
            },
            results: vec![RequestResult {
                path: "a.ferro.json".to_owned(),
                name: None,
                ok: true,
                request: Some(RequestSummary {
                    method: HttpMethod::Get,
                    url: "https://example.test/".to_owned(),
                }),
                response: None,
                error: None,
            }],
        };
        let json = serde_json::to_string(&report).expect("serialize");
        let decoded: RunReport = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(decoded, report);
    }
}
