use std::path::{Component, Path};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use reqwest::multipart::{Form, Part};
use reqwest::{Method, RequestBuilder};
use url::Url;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::request::{
    ApiKeyLocation, AuthConfig, HttpMethod, KeyValuePair, MultipartField, MultipartFieldKind,
    RequestBody, RequestFile,
};

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
pub const MAX_TIMEOUT_MS: u64 = 600_000;

pub struct HttpClients {
    pub(crate) following: reqwest::Client,
    pub(crate) no_redirect: reqwest::Client,
}

impl HttpClients {
    pub fn new() -> Self {
        Self {
            following: build_client(reqwest::redirect::Policy::limited(10)),
            no_redirect: build_client(reqwest::redirect::Policy::none()),
        }
    }
}

impl Default for HttpClients {
    fn default() -> Self {
        Self::new()
    }
}

fn build_client(redirect_policy: reqwest::redirect::Policy) -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(DEFAULT_TIMEOUT)
        .redirect(redirect_policy)
        .gzip(true)
        .brotli(true)
        .deflate(true)
        .build()
        .unwrap_or_else(|error| {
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
    builder = apply_body(builder, &file.body, workspace_root).await?;
    builder = builder.headers(build_headers(&file.headers)?);

    let timeout = resolve_timeout(file.settings.timeout_ms);
    builder = builder.timeout(timeout);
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
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(FerroError::new(
            ErrorCode::InvalidUrl,
            "Enter a URL before sending the request",
        ));
    }
    let url = Url::parse(trimmed).map_err(|error| {
        FerroError::new(
            ErrorCode::InvalidUrl,
            "Invalid URL. Include a scheme such as https://",
        )
        .with_detail(error.to_string())
    })?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(FerroError::new(
            ErrorCode::InvalidUrl,
            "Only http:// and https:// URLs are supported",
        ));
    }
    if url.host_str().is_none() {
        return Err(FerroError::new(
            ErrorCode::InvalidUrl,
            "The URL is missing a host",
        ));
    }
    Ok(url)
}

fn apply_query_pairs(url: &mut Url, pairs: &[(String, String)]) {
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

fn has_enabled_authorization_header(headers: &[KeyValuePair]) -> bool {
    headers
        .iter()
        .any(|header| header.enabled && header.key.eq_ignore_ascii_case("authorization"))
}

fn apply_auth(builder: RequestBuilder, auth: &AuthConfig) -> FerroResult<RequestBuilder> {
    match auth {
        AuthConfig::None => Ok(builder),
        AuthConfig::Bearer { token } => {
            let value = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| {
                FerroError::new(
                    ErrorCode::InvalidInput,
                    "The bearer token contains invalid characters",
                )
            })?;
            Ok(builder.header(AUTHORIZATION, value))
        }
        AuthConfig::Basic { username, password } => {
            let credentials = STANDARD.encode(format!("{username}:{password}"));
            let value = HeaderValue::from_str(&format!("Basic {credentials}")).map_err(|_| {
                FerroError::new(
                    ErrorCode::InvalidInput,
                    "The basic auth credentials contain invalid characters",
                )
            })?;
            Ok(builder.header(AUTHORIZATION, value))
        }
        AuthConfig::ApiKey {
            key,
            value,
            location: ApiKeyLocation::Header,
        } => {
            let name = HeaderName::from_bytes(key.as_bytes()).map_err(|_| {
                FerroError::new(
                    ErrorCode::InvalidInput,
                    format!("Invalid API key header name: {key}"),
                )
            })?;
            let value = HeaderValue::from_str(value).map_err(|_| {
                FerroError::new(
                    ErrorCode::InvalidInput,
                    "The API key value contains invalid characters",
                )
            })?;
            Ok(builder.header(name, value))
        }
        AuthConfig::ApiKey {
            location: ApiKeyLocation::Query,
            ..
        } => Ok(builder),
    }
}

fn build_headers(entries: &[KeyValuePair]) -> FerroResult<HeaderMap> {
    let mut headers = HeaderMap::new();
    for entry in entries.iter().filter(|entry| entry.enabled) {
        let name = HeaderName::from_bytes(entry.key.as_bytes()).map_err(|_| {
            FerroError::new(
                ErrorCode::InvalidInput,
                format!("Invalid header name: {}", entry.key),
            )
        })?;
        let value = HeaderValue::from_str(&entry.value).map_err(|_| {
            FerroError::new(
                ErrorCode::InvalidInput,
                format!("Invalid value for header {name}"),
            )
        })?;
        headers.append(name, value);
    }
    Ok(headers)
}

async fn apply_body(
    builder: RequestBuilder,
    body: &RequestBody,
    workspace_root: Option<&Path>,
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
        RequestBody::FormUrlEncoded { fields } => {
            let pairs: Vec<(&str, &str)> = fields
                .iter()
                .filter(|field| field.enabled)
                .map(|field| (field.key.as_str(), field.value.as_str()))
                .collect();
            Ok(builder.form(&pairs))
        }
        RequestBody::Multipart { fields } => build_multipart(builder, fields, workspace_root).await,
        RequestBody::Binary { file_path } => {
            let Some(root) = workspace_root else {
                return Err(workspace_required_error());
            };
            let bytes = read_workspace_file(root, file_path).await?;
            let mime = mime_guess::from_path(file_path).first_or_octet_stream();
            Ok(builder.header(CONTENT_TYPE, mime.as_ref()).body(bytes))
        }
    }
}

async fn build_multipart(
    builder: RequestBuilder,
    fields: &[MultipartField],
    workspace_root: Option<&Path>,
) -> FerroResult<RequestBuilder> {
    let has_file_field = fields
        .iter()
        .any(|field| field.enabled && field.kind == MultipartFieldKind::File);
    if has_file_field && workspace_root.is_none() {
        return Err(workspace_required_error());
    }

    let mut form = Form::new();
    for field in fields.iter().filter(|field| field.enabled) {
        match field.kind {
            MultipartFieldKind::Text => {
                form = form.text(field.key.clone(), field.value.clone());
            }
            MultipartFieldKind::File => {
                let Some(root) = workspace_root else {
                    return Err(workspace_required_error());
                };
                let file_path = field.file_path.as_deref().unwrap_or_default();
                let bytes = read_workspace_file(root, file_path).await?;
                let mime = mime_guess::from_path(file_path).first_or_octet_stream();
                let part = Part::bytes(bytes)
                    .file_name(file_name_for(file_path))
                    .mime_str(mime.as_ref())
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

async fn read_workspace_file(root: &Path, file_path: &str) -> FerroResult<Vec<u8>> {
    let relative = Path::new(file_path);
    if relative.as_os_str().is_empty() {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "The request body file path is empty",
        ));
    }
    if relative.is_absolute() {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "File paths must be relative to the workspace",
        ));
    }

    let mut resolved = root.to_path_buf();
    for component in relative.components() {
        match component {
            Component::Normal(part) => resolved.push(part),
            Component::CurDir => {}
            _ => {
                return Err(FerroError::new(
                    ErrorCode::InvalidInput,
                    "File paths must stay inside the workspace",
                ));
            }
        }
    }

    tokio::fs::read(&resolved).await.map_err(|error| {
        FerroError::new(ErrorCode::Io, "Failed to read the request body file")
            .with_detail(error.to_string())
            .with_path(file_path)
    })
}

fn file_name_for(file_path: &str) -> String {
    Path::new(file_path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("file")
        .to_owned()
}

fn workspace_required_error() -> FerroError {
    FerroError::new(
        ErrorCode::InvalidInput,
        "File bodies require an open workspace (available in Phase 2)",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::request::{MultipartField, MultipartFieldKind};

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
        assert_eq!(
            error.message,
            "File bodies require an open workspace (available in Phase 2)"
        );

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
        assert_eq!(
            error.message,
            "File bodies require an open workspace (available in Phase 2)"
        );
    }

    #[tokio::test]
    async fn file_bodies_are_read_from_the_workspace() {
        let directory =
            std::env::temp_dir().join(format!("ferroapi-workspace-{}", uuid::Uuid::now_v7()));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let payload = b"\x00binary\xFF";
        tokio::fs::write(directory.join("payload.bin"), payload)
            .await
            .unwrap();

        let mut file = request_file("https://example.test/upload");
        file.body = RequestBody::Binary {
            file_path: "payload.bin".to_owned(),
        };
        let built = build_request(&reqwest::Client::new(), &file, Some(&directory))
            .await
            .unwrap();
        assert_eq!(body_bytes(&built), payload);
        assert_eq!(
            header_values(&built, CONTENT_TYPE),
            vec!["application/octet-stream"]
        );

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
