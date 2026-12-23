use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use bytes::Bytes;
use reqwest::header::{CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use reqwest::multipart::{Form, Part};
use reqwest::{Method, RequestBuilder};
use tokio_util::io::ReaderStream;
use url::Url;

use crate::cookies::CookieJar;
use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::request::{
    ApiKeyLocation, AuthConfig, HttpMethod, KeyValuePair, MultipartField, MultipartFieldKind,
    RequestBody, RequestFile,
};
use crate::storage::WorkspaceGuard;

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
pub const MAX_TIMEOUT_MS: u64 = 600_000;
/// Largest file that may be attached to a request, in bytes.
pub const MAX_FILE_BODY_BYTES: u64 = 1024 * 1024 * 1024;
/// Preloaded file bodies keyed by workspace-relative path.
pub type FileBodyCache = HashMap<String, Bytes>;

pub struct HttpClients {
    pub(crate) following: reqwest::Client,
    pub(crate) no_redirect: reqwest::Client,
    /// Client without a total request timeout, used for long-lived SSE streams.
    pub(crate) streaming: reqwest::Client,
    /// In-memory cookie jar shared by desktop requests.
    pub(crate) cookies: Arc<CookieJar>,
}

impl HttpClients {
    pub fn new() -> Self {
        Self {
            following: build_client(
                reqwest::redirect::Policy::limited(10),
                Some(DEFAULT_TIMEOUT),
            ),
            no_redirect: build_client(reqwest::redirect::Policy::none(), Some(DEFAULT_TIMEOUT)),
            streaming: build_client(reqwest::redirect::Policy::limited(10), None),
            cookies: Arc::new(CookieJar::new()),
        }
    }
}

impl Default for HttpClients {
    fn default() -> Self {
        Self::new()
    }
}

fn build_client(
    redirect_policy: reqwest::redirect::Policy,
    timeout: Option<Duration>,
) -> reqwest::Client {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(redirect_policy)
        .gzip(true)
        .brotli(true)
        .deflate(true);
    if let Some(timeout) = timeout {
        builder = builder.timeout(timeout);
    }
    builder.build().unwrap_or_else(|error| {
        log::error!("Failed to build the HTTP client: {error}");
        reqwest::Client::new()
    })
}

#[derive(Debug)]
pub struct BuiltRequest {
    pub request: reqwest::Request,
    pub timeout: Duration,
    pub follow_redirects: bool,
    pub url: Url,
}

/// Turn a request document into a prepared `reqwest` request.
///
/// Query parameters and API keys are appended to the raw query string so an
/// already-encoded value such as `%20` is sent exactly once.
pub async fn build_request(
    client: &reqwest::Client,
    file: &RequestFile,
    workspace_root: Option<&Path>,
) -> FerroResult<BuiltRequest> {
    build_request_inner(client, file, workspace_root, None, true).await
}

/// Build a request for a long-lived stream: no total timeout is applied.
pub async fn build_stream_request(
    client: &reqwest::Client,
    file: &RequestFile,
    workspace_root: Option<&Path>,
) -> FerroResult<BuiltRequest> {
    build_request_inner(client, file, workspace_root, None, false).await
}

/// Build a request whose file bodies are served from a preloaded cache.
pub async fn build_request_with_files(
    client: &reqwest::Client,
    file: &RequestFile,
    workspace_root: Option<&Path>,
    files: &FileBodyCache,
) -> FerroResult<BuiltRequest> {
    build_request_inner(client, file, workspace_root, Some(files), true).await
}

async fn build_request_inner(
    client: &reqwest::Client,
    file: &RequestFile,
    workspace_root: Option<&Path>,
    files: Option<&FileBodyCache>,
    apply_timeout: bool,
) -> FerroResult<BuiltRequest> {
    let explicit_authorization = has_enabled_authorization_header(&file.headers);
    let mut url = parse_url(&file.url)?;

    let mut query_pairs: Vec<(String, String)> = file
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
        query_pairs.push((key.clone(), value.clone()));
    }
    apply_query_pairs(&mut url, &query_pairs);

    let method = reqwest_method(file.method);
    let mut builder = client.request(method, url.clone());
    if !explicit_authorization {
        builder = apply_auth(builder, &file.auth)?;
    }
    builder = apply_body(builder, &file.body, workspace_root, files).await?;
    builder = builder.headers(build_headers(&file.headers)?);

    let timeout = resolve_timeout(file.settings.timeout_ms);
    if apply_timeout {
        builder = builder.timeout(timeout);
    }
    let request = builder.build().map_err(|error| {
        FerroError::new(ErrorCode::InvalidInput, "Could not build the request")
            .with_detail(error.without_url().to_string())
    })?;

    Ok(BuiltRequest {
        request,
        timeout,
        follow_redirects: file.settings.follow_redirects != Some(false),
        url,
    })
}

fn parse_url(raw: &str) -> FerroResult<Url> {
    parse_url_with_schemes(
        raw,
        &["http", "https"],
        "Invalid URL. Include a scheme such as https://",
        "Only http:// and https:// URLs are supported",
    )
}

/// Parse a WebSocket URL for the live connection layer.
pub(crate) fn parse_websocket_url(raw: &str) -> FerroResult<Url> {
    parse_url_with_schemes(
        raw,
        &["ws", "wss"],
        "Invalid URL. Include a scheme such as wss://",
        "Only ws:// and wss:// URLs are supported for WebSocket connections",
    )
}

fn parse_url_with_schemes(
    raw: &str,
    schemes: &[&str],
    invalid_message: &str,
    scheme_message: &str,
) -> FerroResult<Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(FerroError::new(
            ErrorCode::InvalidUrl,
            "Enter a URL before sending the request",
        ));
    }
    let url = Url::parse(trimmed).map_err(|error| {
        FerroError::new(ErrorCode::InvalidUrl, invalid_message).with_detail(error.to_string())
    })?;
    if !schemes.iter().any(|scheme| url.scheme() == *scheme) {
        return Err(FerroError::new(ErrorCode::InvalidUrl, scheme_message));
    }
    if url.host_str().is_none() {
        return Err(FerroError::new(
            ErrorCode::InvalidUrl,
            "The URL is missing a host",
        ));
    }
    Ok(url)
}

pub(crate) fn apply_query_pairs(url: &mut Url, pairs: &[(String, String)]) {
    if pairs.is_empty() {
        return;
    }
    let mut query = url.query().unwrap_or_default().to_owned();
    for (key, value) in pairs {
        if !query.is_empty() && !query.ends_with('&') {
            query.push('&');
        }
        query.push_str(key);
        query.push('=');
        query.push_str(value);
    }
    url.set_query(Some(&query));
}

fn resolve_timeout(timeout_ms: Option<u64>) -> Duration {
    match timeout_ms {
        Some(timeout_ms) => Duration::from_millis(timeout_ms.clamp(1, MAX_TIMEOUT_MS)),
        None => DEFAULT_TIMEOUT,
    }
}

fn reqwest_method(method: HttpMethod) -> Method {
    match method {
        HttpMethod::Get => Method::GET,
        HttpMethod::Post => Method::POST,
        HttpMethod::Put => Method::PUT,
        HttpMethod::Patch => Method::PATCH,
        HttpMethod::Delete => Method::DELETE,
        HttpMethod::Head => Method::HEAD,
        HttpMethod::Options => Method::OPTIONS,
    }
}

pub(crate) fn has_enabled_authorization_header(headers: &[KeyValuePair]) -> bool {
    headers
        .iter()
        .any(|header| header.enabled && header.key.eq_ignore_ascii_case("authorization"))
}

/// Header pairs produced by the auth tab. Query API keys are handled separately.
pub(crate) fn auth_header_pairs(auth: &AuthConfig) -> FerroResult<Vec<(String, String)>> {
    match auth {
        AuthConfig::None => Ok(Vec::new()),
        AuthConfig::Bearer { token } => {
            HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| {
                FerroError::new(
                    ErrorCode::InvalidInput,
                    "The bearer token contains invalid characters",
                )
            })?;
            Ok(vec![(
                "Authorization".to_owned(),
                format!("Bearer {token}"),
            )])
        }
        AuthConfig::Basic { username, password } => {
            let credentials = STANDARD.encode(format!("{username}:{password}"));
            HeaderValue::from_str(&format!("Basic {credentials}")).map_err(|_| {
                FerroError::new(
                    ErrorCode::InvalidInput,
                    "The basic auth credentials contain invalid characters",
                )
            })?;
            Ok(vec![(
                "Authorization".to_owned(),
                format!("Basic {credentials}"),
            )])
        }
        AuthConfig::ApiKey {
            key,
            value,
            location: ApiKeyLocation::Header,
        } => {
            HeaderName::from_bytes(key.as_bytes()).map_err(|_| {
                FerroError::new(
                    ErrorCode::InvalidInput,
                    format!("Invalid API key header name: {key}"),
                )
            })?;
            HeaderValue::from_str(value).map_err(|_| {
                FerroError::new(
                    ErrorCode::InvalidInput,
                    "The API key value contains invalid characters",
                )
            })?;
            Ok(vec![(key.clone(), value.clone())])
        }
        AuthConfig::ApiKey {
            location: ApiKeyLocation::Query,
            ..
        } => Ok(Vec::new()),
    }
}

fn apply_auth(builder: RequestBuilder, auth: &AuthConfig) -> FerroResult<RequestBuilder> {
    let mut builder = builder;
    for (name, value) in auth_header_pairs(auth)? {
        builder = builder.header(name, value);
    }
    Ok(builder)
}

/// Validated header pairs, preserving their original order and duplicates.
pub(crate) fn header_pairs(entries: &[KeyValuePair]) -> FerroResult<Vec<(String, String)>> {
    let mut pairs = Vec::new();
    for entry in entries.iter().filter(|entry| entry.enabled) {
        HeaderName::from_bytes(entry.key.as_bytes()).map_err(|_| {
            FerroError::new(
                ErrorCode::InvalidInput,
                format!("Invalid header name: {}", entry.key),
            )
        })?;
        HeaderValue::from_str(&entry.value).map_err(|_| {
            FerroError::new(
                ErrorCode::InvalidInput,
                format!("Invalid value for header {}", entry.key),
            )
        })?;
        pairs.push((entry.key.clone(), entry.value.clone()));
    }
    Ok(pairs)
}

fn build_headers(entries: &[KeyValuePair]) -> FerroResult<HeaderMap> {
    let mut headers = HeaderMap::new();
    for (name, value) in header_pairs(entries)? {
        let name = HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| FerroError::new(ErrorCode::InvalidInput, "Invalid header name"))?;
        let value = HeaderValue::from_str(&value)
            .map_err(|_| FerroError::new(ErrorCode::InvalidInput, "Invalid header value"))?;
        headers.append(name, value);
    }
    Ok(headers)
}

async fn apply_body(
    builder: RequestBuilder,
    body: &RequestBody,
    workspace_root: Option<&Path>,
    files: Option<&FileBodyCache>,
) -> FerroResult<RequestBuilder> {
    match body {
        RequestBody::None => Ok(builder),
        RequestBody::Json { raw } => Ok(builder
            .header(CONTENT_TYPE, "application/json")
            .body(raw.clone())),
        RequestBody::Text { raw } => Ok(builder
            .header(CONTENT_TYPE, "text/plain; charset=utf-8")
            .body(raw.clone())),
        RequestBody::Xml { raw } => Ok(builder
            .header(CONTENT_TYPE, "application/xml")
            .body(raw.clone())),
        RequestBody::Graphql {
            query,
            variables,
            operation_name,
        } => {
            let payload = crate::graphql::build_payload(query, variables, operation_name)?;
            Ok(builder
                .header(CONTENT_TYPE, "application/json")
                .body(payload))
        }
        RequestBody::FormUrlEncoded { fields } => {
            let pairs: Vec<(&str, &str)> = fields
                .iter()
                .filter(|field| field.enabled)
                .map(|field| (field.key.as_str(), field.value.as_str()))
                .collect();
            Ok(builder.form(&pairs))
        }
        RequestBody::Multipart { fields } => {
            build_multipart(builder, fields, workspace_root, files).await
        }
        RequestBody::Binary { file_path } => {
            let file = open_body_file(workspace_root, file_path, files).await?;
            match file.source {
                BodySource::Bytes(bytes) => Ok(builder.header(CONTENT_TYPE, file.mime).body(bytes)),
                BodySource::Stream(stream) => Ok(builder
                    .header(CONTENT_TYPE, file.mime)
                    .body(reqwest::Body::wrap_stream(ReaderStream::new(stream)))),
            }
        }
    }
}

async fn build_multipart(
    builder: RequestBuilder,
    fields: &[MultipartField],
    workspace_root: Option<&Path>,
    files: Option<&FileBodyCache>,
) -> FerroResult<RequestBuilder> {
    let has_file_field = fields
        .iter()
        .any(|field| field.enabled && field.kind == MultipartFieldKind::File);
    if has_file_field && workspace_root.is_none() && files.is_none() {
        return Err(workspace_required_error());
    }

    let mut form = Form::new();
    for field in fields.iter().filter(|field| field.enabled) {
        match field.kind {
            MultipartFieldKind::Text => {
                form = form.text(field.key.clone(), field.value.clone());
            }
            MultipartFieldKind::File => {
                let file_path = field.file_path.as_deref().unwrap_or_default();
                let file = open_body_file(workspace_root, file_path, files).await?;
                let part = match file.source {
                    BodySource::Bytes(bytes) => Part::bytes(bytes.to_vec()),
                    BodySource::Stream(stream) => Part::stream_with_length(
                        reqwest::Body::wrap_stream(ReaderStream::new(stream)),
                        file.len,
                    ),
                }
                .file_name(file.name)
                .mime_str(&file.mime)
                .map_err(|_| {
                    FerroError::new(
                        ErrorCode::InvalidInput,
                        "Could not set the multipart file content type",
                    )
                })?;
                form = form.part(field.key.clone(), part);
            }
        }
    }
    Ok(builder.multipart(form))
}

enum BodySource {
    Bytes(Bytes),
    Stream(tokio::fs::File),
}

struct BodyFile {
    name: String,
    mime: String,
    len: u64,
    source: BodySource,
}

async fn open_body_file(
    workspace_root: Option<&Path>,
    file_path: &str,
    files: Option<&FileBodyCache>,
) -> FerroResult<BodyFile> {
    let relative = Path::new(file_path);
    if relative.as_os_str().is_empty() {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "Choose a file for the request body",
        ));
    }
    let name = relative
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("file")
        .to_owned();
    let mime = mime_guess::from_path(relative)
        .first_or_octet_stream()
        .to_string();

    if let Some(bytes) = files.and_then(|files| files.get(file_path)) {
        return Ok(BodyFile {
            name,
            mime,
            len: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
            source: BodySource::Bytes(bytes.clone()),
        });
    }

    let Some(root) = workspace_root else {
        return Err(workspace_required_error());
    };
    let guard = WorkspaceGuard::new(root)?;
    let resolved = guard.resolve_existing(file_path)?;
    let metadata = tokio::fs::metadata(&resolved).await.map_err(|error| {
        FerroError::new(ErrorCode::Io, "Failed to inspect the request body file")
            .with_detail(error.to_string())
            .with_path(file_path)
    })?;
    if !metadata.is_file() {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "The request body file is not a regular file",
        )
        .with_path(file_path));
    }
    if metadata.len() > MAX_FILE_BODY_BYTES {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "The request body file is too large",
        )
        .with_detail(format!("Limit: {MAX_FILE_BODY_BYTES} bytes"))
        .with_path(file_path));
    }
    let file = tokio::fs::File::open(&resolved).await.map_err(|error| {
        FerroError::new(ErrorCode::Io, "Failed to open the request body file")
            .with_detail(error.to_string())
            .with_path(file_path)
    })?;
    Ok(BodyFile {
        name,
        mime,
        len: metadata.len(),
        source: BodySource::Stream(file),
    })
}

fn workspace_required_error() -> FerroError {
    FerroError::new(
        ErrorCode::InvalidInput,
        "File bodies require an open workspace",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::request::{MultipartField, MultipartFieldKind};
    use reqwest::header::AUTHORIZATION;

    fn request_file(url: &str) -> RequestFile {
        RequestFile {
            url: url.to_owned(),
            ..RequestFile::default()
        }
    }

    async fn build(file: &RequestFile) -> BuiltRequest {
        build_request(&reqwest::Client::new(), file, None)
            .await
            .unwrap()
    }

    fn header_values(built: &BuiltRequest, name: reqwest::header::HeaderName) -> Vec<String> {
        built
            .request
            .headers()
            .get_all(name)
            .iter()
            .map(|value| value.to_str().unwrap().to_owned())
            .collect()
    }

    fn body_bytes(built: &BuiltRequest) -> &[u8] {
        built
            .request
            .body()
            .and_then(reqwest::Body::as_bytes)
            .unwrap()
    }

    #[tokio::test]
    async fn query_params_are_appended_without_double_encoding() {
        let mut file = request_file("https://example.test/items?existing=a%20b");
        file.params = vec![
            KeyValuePair {
                key: "q".to_owned(),
                value: "hello%20world".to_owned(),
                enabled: true,
            },
            KeyValuePair {
                key: "token".to_owned(),
                value: "{{token}}".to_owned(),
                enabled: true,
            },
            KeyValuePair {
                key: "off".to_owned(),
                value: "1".to_owned(),
                enabled: false,
            },
        ];

        let built = build(&file).await;
        assert_eq!(
            built.request.url().query(),
            Some("existing=a%20b&q=hello%20world&token={{token}}")
        );
    }

    #[tokio::test]
    async fn disabled_headers_are_not_sent() {
        let mut file = request_file("https://example.test/");
        file.headers = vec![
            KeyValuePair {
                key: "x-enabled".to_owned(),
                value: "yes".to_owned(),
                enabled: true,
            },
            KeyValuePair {
                key: "x-disabled".to_owned(),
                value: "no".to_owned(),
                enabled: false,
            },
        ];

        let built = build(&file).await;
        assert_eq!(
            header_values(&built, HeaderName::from_static("x-enabled")),
            vec!["yes"]
        );
        assert!(built.request.headers().get("x-disabled").is_none());
    }

    #[tokio::test]
    async fn bearer_auth_sets_an_authorization_header() {
        let mut file = request_file("https://example.test/");
        file.auth = AuthConfig::Bearer {
            token: "secret".to_owned(),
        };

        let built = build(&file).await;
        assert_eq!(header_values(&built, AUTHORIZATION), vec!["Bearer secret"]);
    }

    #[tokio::test]
    async fn basic_auth_is_base64_encoded() {
        let mut file = request_file("https://example.test/");
        file.auth = AuthConfig::Basic {
            username: "user".to_owned(),
            password: "pass".to_owned(),
        };

        let built = build(&file).await;
        assert_eq!(
            header_values(&built, AUTHORIZATION),
            vec!["Basic dXNlcjpwYXNz"]
        );
    }

    #[tokio::test]
    async fn api_key_can_be_sent_as_header_or_query() {
        let mut header_file = request_file("https://example.test/");
        header_file.auth = AuthConfig::ApiKey {
            key: "X-Api-Key".to_owned(),
            value: "secret".to_owned(),
            location: ApiKeyLocation::Header,
        };
        let built = build(&header_file).await;
        assert_eq!(
            header_values(&built, HeaderName::from_static("x-api-key")),
            vec!["secret"]
        );

        let mut query_file = request_file("https://example.test/items?existing=1");
        query_file.params = vec![KeyValuePair {
            key: "p".to_owned(),
            value: "2".to_owned(),
            enabled: true,
        }];
        query_file.auth = AuthConfig::ApiKey {
            key: "api_key".to_owned(),
            value: "secret".to_owned(),
            location: ApiKeyLocation::Query,
        };
        let built = build(&query_file).await;
        assert_eq!(
            built.request.url().query(),
            Some("existing=1&p=2&api_key=secret")
        );
    }

    #[tokio::test]
    async fn explicit_authorization_header_wins_over_the_auth_tab() {
        let mut file = request_file("https://example.test/");
        file.auth = AuthConfig::Bearer {
            token: "ignored".to_owned(),
        };
        file.headers = vec![KeyValuePair {
            key: "Authorization".to_owned(),
            value: "Custom token".to_owned(),
            enabled: true,
        }];

        let built = build(&file).await;
        assert_eq!(header_values(&built, AUTHORIZATION), vec!["Custom token"]);
    }

    #[tokio::test]
    async fn disabled_authorization_header_does_not_block_the_auth_tab() {
        let mut file = request_file("https://example.test/");
        file.auth = AuthConfig::Bearer {
            token: "used".to_owned(),
        };
        file.headers = vec![KeyValuePair {
            key: "Authorization".to_owned(),
            value: "ignored".to_owned(),
            enabled: false,
        }];

        let built = build(&file).await;
        assert_eq!(header_values(&built, AUTHORIZATION), vec!["Bearer used"]);
    }

    #[tokio::test]
    async fn explicit_content_type_overrides_the_auto_header() {
        let mut file = request_file("https://example.test/");
        file.body = RequestBody::Json {
            raw: "{\"a\":1}".to_owned(),
        };
        let built = build(&file).await;
        assert_eq!(
            header_values(&built, CONTENT_TYPE),
            vec!["application/json"]
        );

        file.headers = vec![KeyValuePair {
            key: "content-type".to_owned(),
            value: "application/vnd.api+json".to_owned(),
            enabled: true,
        }];
        let built = build(&file).await;
        assert_eq!(
            header_values(&built, CONTENT_TYPE),
            vec!["application/vnd.api+json"]
        );

        file.headers[0].enabled = false;
        let built = build(&file).await;
        assert_eq!(
            header_values(&built, CONTENT_TYPE),
            vec!["application/json"]
        );
    }

    #[tokio::test]
    async fn graphql_body_sends_a_json_payload_with_headers_and_auth() {
        use serde_json::json;
        use wiremock::matchers::{body_json, header, method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let server = MockServer::start().await;
        let payload = json!({
            "query": "query Viewer($id: ID!) { viewer(id: $id) { id } }",
            "operationName": "Viewer",
            "variables": {"id": 1}
        });
        Mock::given(method("POST"))
            .and(path("/graphql"))
            .and(header("content-type", "application/json"))
            .and(header("authorization", "Bearer secret-token"))
            .and(header("x-custom", "yes"))
            .and(body_json(&payload))
            .respond_with(ResponseTemplate::new(200))
            .expect(1)
            .mount(&server)
            .await;

        let mut file = request_file(&format!("{}/graphql", server.uri()));
        file.method = HttpMethod::Post;
        file.auth = AuthConfig::Bearer {
            token: "secret-token".to_owned(),
        };
        file.headers = vec![KeyValuePair {
            key: "X-Custom".to_owned(),
            value: "yes".to_owned(),
            enabled: true,
        }];
        file.body = RequestBody::Graphql {
            query: "query Viewer($id: ID!) { viewer(id: $id) { id } }".to_owned(),
            variables: "{\"id\": 1}".to_owned(),
            operation_name: "Viewer".to_owned(),
        };

        let built = build(&file).await;
        assert_eq!(
            header_values(&built, CONTENT_TYPE),
            vec!["application/json"]
        );
        assert_eq!(
            header_values(&built, AUTHORIZATION),
            vec!["Bearer secret-token"]
        );
        assert_eq!(
            body_bytes(&built),
            br#"{"query":"query Viewer($id: ID!) { viewer(id: $id) { id } }","operationName":"Viewer","variables":{"id":1}}"#
        );

        let response = reqwest::Client::new()
            .execute(built.request)
            .await
            .expect("graphql request was sent");
        assert_eq!(response.status().as_u16(), 200);
    }

    #[tokio::test]
    async fn graphql_body_supports_empty_variables_and_omits_blank_operation_names() {
        let mut file = request_file("https://example.test/graphql");
        file.method = HttpMethod::Post;
        file.body = RequestBody::Graphql {
            query: "query { viewer { id } }".to_owned(),
            variables: "   ".to_owned(),
            operation_name: "  ".to_owned(),
        };

        let built = build(&file).await;
        assert_eq!(
            header_values(&built, CONTENT_TYPE),
            vec!["application/json"]
        );
        assert_eq!(
            body_bytes(&built),
            br#"{"query":"query { viewer { id } }","variables":{}}"#
        );
    }

    #[tokio::test]
    async fn graphql_body_rejects_invalid_input_before_sending() {
        let mut file = request_file("https://example.test/graphql");
        file.method = HttpMethod::Post;
        file.body = RequestBody::Graphql {
            query: "query { viewer { id } }".to_owned(),
            variables: "{\"token\":\"variable-secret\"".to_owned(),
            operation_name: String::new(),
        };

        let error = build_request(&reqwest::Client::new(), &file, None)
            .await
            .expect_err("invalid variables");
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert_eq!(
            error.message,
            "GraphQL variables must be a valid JSON object"
        );
        assert!(error.detail.is_none());
        assert!(!error.message.contains("variable-secret"));

        file.body = RequestBody::Graphql {
            query: "   ".to_owned(),
            variables: "{}".to_owned(),
            operation_name: String::new(),
        };
        let error = build_request(&reqwest::Client::new(), &file, None)
            .await
            .expect_err("empty query");
        assert_eq!(error.code, ErrorCode::InvalidInput);
    }

    #[tokio::test]
    async fn form_fields_skip_disabled_entries() {
        let mut file = request_file("https://example.test/");
        file.body = RequestBody::FormUrlEncoded {
            fields: vec![
                KeyValuePair {
                    key: "a".to_owned(),
                    value: "hello world".to_owned(),
                    enabled: true,
                },
                KeyValuePair {
                    key: "b".to_owned(),
                    value: "skipped".to_owned(),
                    enabled: false,
                },
            ],
        };

        let built = build(&file).await;
        assert_eq!(body_bytes(&built), b"a=hello+world");
        assert_eq!(
            header_values(&built, CONTENT_TYPE),
            vec!["application/x-www-form-urlencoded"]
        );
    }

    #[tokio::test]
    async fn file_bodies_require_a_workspace() {
        let mut file = request_file("https://example.test/");
        file.body = RequestBody::Binary {
            file_path: "payload.bin".to_owned(),
        };
        let error = build_request(&reqwest::Client::new(), &file, None)
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert_eq!(error.message, "File bodies require an open workspace");

        file.body = RequestBody::Multipart {
            fields: vec![MultipartField {
                key: "file".to_owned(),
                value: String::new(),
                enabled: true,
                kind: MultipartFieldKind::File,
                file_path: Some("payload.bin".to_owned()),
            }],
        };
        let error = build_request(&reqwest::Client::new(), &file, None)
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert_eq!(error.message, "File bodies require an open workspace");
    }

    #[tokio::test]
    async fn file_bodies_are_read_from_the_workspace() {
        use wiremock::matchers::{body_bytes, method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let directory =
            std::env::temp_dir().join(format!("ferroapi-workspace-{}", uuid::Uuid::now_v7()));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let payload = b"\x00binary\xFF";
        tokio::fs::write(directory.join("payload.bin"), payload)
            .await
            .unwrap();

        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/upload"))
            .and(body_bytes(payload.to_vec()))
            .respond_with(ResponseTemplate::new(200))
            .expect(1)
            .mount(&server)
            .await;

        let mut file = request_file(&format!("{}/upload", server.uri()));
        file.method = HttpMethod::Post;
        file.body = RequestBody::Binary {
            file_path: "payload.bin".to_owned(),
        };
        let built = build_request(&reqwest::Client::new(), &file, Some(&directory))
            .await
            .unwrap();
        assert_eq!(
            header_values(&built, CONTENT_TYPE),
            vec!["application/octet-stream"]
        );
        reqwest::Client::new()
            .execute(built.request)
            .await
            .expect("file body was streamed to the server");

        file.body = RequestBody::Multipart {
            fields: vec![MultipartField {
                key: "file".to_owned(),
                value: String::new(),
                enabled: true,
                kind: MultipartFieldKind::File,
                file_path: Some("payload.bin".to_owned()),
            }],
        };
        let built = build_request(&reqwest::Client::new(), &file, Some(&directory))
            .await
            .unwrap();
        let content_type = built
            .request
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        assert!(content_type.starts_with("multipart/form-data; boundary="));

        tokio::fs::remove_dir_all(&directory).await.unwrap();
    }

    #[tokio::test]
    async fn multipart_text_fields_do_not_require_a_workspace() {
        let mut file = request_file("https://example.test/");
        file.body = RequestBody::Multipart {
            fields: vec![MultipartField {
                key: "name".to_owned(),
                value: "Ferro".to_owned(),
                enabled: true,
                kind: MultipartFieldKind::Text,
                file_path: None,
            }],
        };

        let built = build(&file).await;
        let content_type = built
            .request
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        assert!(content_type.starts_with("multipart/form-data; boundary="));
    }

    #[tokio::test]
    async fn invalid_urls_are_rejected() {
        for url in ["", "example.com/api", "ftp://example.com/file"] {
            let error = build_request(&reqwest::Client::new(), &request_file(url), None)
                .await
                .unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidUrl, "url: {url}");
        }
    }

    #[tokio::test]
    async fn invalid_headers_are_rejected() {
        let mut file = request_file("https://example.test/");
        file.headers = vec![KeyValuePair {
            key: "Bad Header".to_owned(),
            value: "value".to_owned(),
            enabled: true,
        }];
        let error = build_request(&reqwest::Client::new(), &file, None)
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);

        file.headers = vec![KeyValuePair {
            key: "x-test".to_owned(),
            value: "bad\nvalue".to_owned(),
            enabled: true,
        }];
        let error = build_request(&reqwest::Client::new(), &file, None)
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);
    }

    #[tokio::test]
    async fn all_http_methods_are_supported() {
        let cases = [
            (HttpMethod::Get, "GET"),
            (HttpMethod::Post, "POST"),
            (HttpMethod::Put, "PUT"),
            (HttpMethod::Patch, "PATCH"),
            (HttpMethod::Delete, "DELETE"),
            (HttpMethod::Head, "HEAD"),
            (HttpMethod::Options, "OPTIONS"),
        ];
        for (method, expected) in cases {
            let mut file = request_file("https://example.test/");
            file.method = method;
            let built = build(&file).await;
            assert_eq!(built.request.method().as_str(), expected);
        }
    }

    #[tokio::test]
    async fn timeout_is_clamped_and_redirects_default_to_following() {
        let mut file = request_file("https://example.test/");
        let built = build(&file).await;
        assert_eq!(built.timeout, DEFAULT_TIMEOUT);
        assert!(built.follow_redirects);

        file.settings.timeout_ms = Some(0);
        let built = build(&file).await;
        assert_eq!(built.timeout, Duration::from_millis(1));

        file.settings.timeout_ms = Some(10_000_000);
        let built = build(&file).await;
        assert_eq!(built.timeout, Duration::from_secs(600));

        file.settings.timeout_ms = Some(50);
        let built = build(&file).await;
        assert_eq!(built.timeout, Duration::from_millis(50));

        file.settings.follow_redirects = Some(false);
        let built = build(&file).await;
        assert!(!built.follow_redirects);
    }
}
