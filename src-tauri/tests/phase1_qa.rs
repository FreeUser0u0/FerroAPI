//! Black-box QA for the Phase 1 seam between the frozen IPC contract
//! (`docs/ipc-contract.md`) and the Rust HTTP core.
//!
//! These tests only use the public `ferro_api_lib` surface plus `wiremock`.

use ferro_api_lib::error::ErrorCode;
use ferro_api_lib::http::executor::{ExecutorConfig, release, response_chunk, save_response, send};
use ferro_api_lib::models::request::{
    ApiKeyLocation, AuthConfig, HttpMethod, KeyValuePair, MultipartField, MultipartFieldKind,
    RequestBody, RequestFile, SendRequestInput,
};
use ferro_api_lib::models::response::{BodyEncoding, BodyKind};
use ferro_api_lib::state::AppState;
use serde_json::json;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn kv(key: &str, value: &str, enabled: bool) -> KeyValuePair {
    KeyValuePair {
        key: key.to_owned(),
        value: value.to_owned(),
        enabled,
    }
}

fn get_input(request_id: &str, url: String) -> SendRequestInput {
    SendRequestInput {
        request_id: request_id.to_owned(),
        request: RequestFile {
            method: HttpMethod::Get,
            url,
            ..RequestFile::default()
        },
        environment_override: None,
    }
}

/// Deletes its file on drop so a failing assertion still cleans up.
struct TempBody(std::path::PathBuf);

impl TempBody {
    fn unique() -> Self {
        let path =
            std::env::temp_dir().join(format!("ferroapi-phase1-qa-{}.bin", uuid::Uuid::now_v7()));
        Self(path)
    }

    fn path_string(&self) -> String {
        self.0.to_string_lossy().into_owned()
    }
}

impl Drop for TempBody {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[test]
fn ui_send_payload_deserializes_every_contract_field() {
    let payload = json!({
        "requestId": "qa-request-1",
        "request": {
            "version": 1,
            "method": "POST",
            "url": "https://api.test/items?existing=a%20b",
            "params": [
                { "key": "page", "value": "2", "enabled": true },
                { "key": "disabled", "value": "x", "enabled": false }
            ],
            "headers": [
                { "key": "X-Trace", "value": "first", "enabled": true },
                { "key": "X-Trace", "value": "second", "enabled": true },
                { "key": "X-Off", "value": "no", "enabled": false }
            ],
            "auth": { "type": "bearer", "token": "qa-token" },
            "body": {
                "type": "formUrlEncoded",
                "fields": [
                    { "key": "name", "value": "Ferro Client", "enabled": true },
                    { "key": "skip", "value": "no", "enabled": false }
                ]
            },
            "settings": { "timeoutMs": 5000, "followRedirects": false },
            "description": "Phase 1 QA",
            "futureField": { "nested": [1, 2, 3] }
        },
        "environmentOverride": "staging"
    });

    let input: SendRequestInput =
        serde_json::from_value(payload).expect("the UI payload must deserialize");

    assert_eq!(input.request_id, "qa-request-1");
    assert_eq!(input.environment_override.as_deref(), Some("staging"));

    let request = &input.request;
    assert_eq!(request.version, 1);
    assert_eq!(request.method, HttpMethod::Post);
    assert_eq!(request.url, "https://api.test/items?existing=a%20b");
    assert_eq!(
        request.params,
        vec![kv("page", "2", true), kv("disabled", "x", false)]
    );
    assert_eq!(
        request.headers,
        vec![
            kv("X-Trace", "first", true),
            kv("X-Trace", "second", true),
            kv("X-Off", "no", false),
        ]
    );
    assert_eq!(
        request.auth,
        AuthConfig::Bearer {
            token: "qa-token".to_owned()
        }
    );
    assert_eq!(
        request.body,
        RequestBody::FormUrlEncoded {
            fields: vec![kv("name", "Ferro Client", true), kv("skip", "no", false)],
        }
    );
    assert_eq!(request.settings.timeout_ms, Some(5000));
    assert_eq!(request.settings.follow_redirects, Some(false));
    assert!(!request.settings.is_empty());
    assert_eq!(request.description.as_deref(), Some("Phase 1 QA"));
    assert_eq!(
        request.extra.get("futureField"),
        Some(&json!({ "nested": [1, 2, 3] }))
    );
}

#[test]
fn ui_payload_defaults_and_tagged_union_names_match_the_contract() {
    let payload = json!({
        "requestId": "qa-request-2",
        "request": {
            "method": "GET",
            "url": "https://api.test/search",
            "params": [],
            "headers": [],
            "auth": {
                "type": "apiKey",
                "key": "api_key",
                "value": "secret",
                "in": "query"
            },
            "body": {
                "type": "multipart",
                "fields": [
                    { "key": "title", "value": "Ferro", "enabled": true, "kind": "text" },
                    {
                        "key": "upload",
                        "value": "",
                        "enabled": false,
                        "kind": "file",
                        "filePath": "docs/payload.txt"
                    }
                ]
            }
        }
    });

    let input: SendRequestInput =
        serde_json::from_value(payload).expect("the minimal UI payload must deserialize");

    assert_eq!(input.request_id, "qa-request-2");
    assert!(input.environment_override.is_none());

    let request = &input.request;
    assert_eq!(request.version, 1);
    assert_eq!(request.method, HttpMethod::Get);
    assert_eq!(
        request.auth,
        AuthConfig::ApiKey {
            key: "api_key".to_owned(),
            value: "secret".to_owned(),
            location: ApiKeyLocation::Query,
        }
    );

    let RequestBody::Multipart { fields } = &request.body else {
        panic!("expected a multipart body");
    };
    assert_eq!(
        fields,
        &vec![
            MultipartField {
                key: "title".to_owned(),
                value: "Ferro".to_owned(),
                enabled: true,
                kind: MultipartFieldKind::Text,
                file_path: None,
            },
            MultipartField {
                key: "upload".to_owned(),
                value: String::new(),
                enabled: false,
                kind: MultipartFieldKind::File,
                file_path: Some("docs/payload.txt".to_owned()),
            },
        ]
    );

    assert!(request.settings.is_empty());
    assert!(request.description.is_none());
    assert!(request.extra.is_empty());

    let serialized = serde_json::to_value(request).expect("RequestFile must serialize");
    assert_eq!(serialized["version"], 1);
    assert_eq!(serialized["method"], "GET");
    assert_eq!(serialized["auth"]["type"], "apiKey");
    assert_eq!(serialized["auth"]["in"], "query");
    assert_eq!(serialized["body"]["type"], "multipart");
    assert_eq!(serialized["body"]["fields"][1]["kind"], "file");
    assert_eq!(
        serialized["body"]["fields"][1]["filePath"],
        "docs/payload.txt"
    );
    assert!(serialized.get("settings").is_none());
    assert!(serialized.get("description").is_none());
}

#[tokio::test]
async fn executor_sends_ui_payload_to_the_server_and_serializes_metadata() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/submit"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_string("accepted")
                .insert_header("content-type", "text/plain"),
        )
        .mount(&server)
        .await;

    let payload = json!({
        "requestId": "qa-exec",
        "request": {
            "version": 1,
            "method": "POST",
            "url": format!("{}/submit", server.uri()),
            "params": [
                { "key": "q", "value": "c%20d", "enabled": true },
                { "key": "skip", "value": "yes", "enabled": false }
            ],
            "headers": [
                { "key": "X-Dup", "value": "one", "enabled": true },
                { "key": "X-Dup", "value": "two", "enabled": true },
                { "key": "X-Off", "value": "no", "enabled": false }
            ],
            "auth": { "type": "bearer", "token": "qa-token" },
            "body": {
                "type": "formUrlEncoded",
                "fields": [
                    { "key": "name", "value": "Ferro Client", "enabled": true },
                    { "key": "hidden", "value": "no", "enabled": false }
                ]
            },
            "settings": { "timeoutMs": 5000, "followRedirects": false }
        }
    });
    let input: SendRequestInput =
        serde_json::from_value(payload).expect("the UI payload must deserialize");

    let state = AppState::with_config(ExecutorConfig {
        max_body_bytes: 1024 * 1024,
        preview_limit_bytes: 1024,
    });
    let meta = send(&state, input).await.expect("the request must succeed");

    let expected_url = format!("{}/submit?q=c%20d", server.uri());
    assert_eq!(meta.request_id, "qa-exec");
    assert_eq!(meta.status, 200);
    assert_eq!(meta.status_text, "OK");
    assert_eq!(meta.url, expected_url);
    assert_eq!(meta.final_url, expected_url);
    assert!(!meta.redirected);
    assert_eq!(meta.content_type.as_deref(), Some("text/plain"));
    assert_eq!(meta.body.kind, BodyKind::Text);
    assert_eq!(meta.body.encoding, BodyEncoding::Utf8);
    assert_eq!(meta.body.preview, "accepted");
    assert!(!meta.body.preview_truncated);
    assert_eq!(meta.body.total_bytes, 8);
    assert_eq!(meta.size.body_bytes, 8);
    assert!(meta.size.headers_bytes > 0);
    assert!(meta.timing.total_ms >= meta.timing.ttfb_ms);
    assert!(meta.received_at > 0);

    let received = server
        .received_requests()
        .await
        .expect("wiremock records requests by default");
    assert_eq!(received.len(), 1);
    let request = &received[0];

    assert_eq!(request.method, wiremock::http::Method::POST);
    assert_eq!(request.url.path(), "/submit");
    assert_eq!(request.url.query(), Some("q=c%20d"));

    let duplicates: Vec<&str> = request
        .headers
        .get_all("x-dup")
        .iter()
        .map(|value| value.to_str().expect("header value must be ASCII"))
        .collect();
    assert_eq!(duplicates, vec!["one", "two"]);
    assert!(request.headers.get("x-off").is_none());
    assert_eq!(
        request
            .headers
            .get("authorization")
            .and_then(|value| value.to_str().ok()),
        Some("Bearer qa-token")
    );
    assert_eq!(
        request
            .headers
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("application/x-www-form-urlencoded")
    );
    assert_eq!(String::from_utf8_lossy(&request.body), "name=Ferro+Client");

    let wire = serde_json::to_value(&meta).expect("HttpResponseMeta must serialize");
    assert_eq!(wire["requestId"], "qa-exec");
    assert_eq!(wire["status"], 200);
    assert_eq!(wire["statusText"], "OK");
    assert!(
        wire["httpVersion"]
            .as_str()
            .is_some_and(|version| version.starts_with("HTTP/"))
    );
    assert!(wire["headers"].is_array());
    assert_eq!(wire["url"], expected_url);
    assert_eq!(wire["finalUrl"], expected_url);
    assert_eq!(wire["redirected"], false);
    assert!(wire["timing"]["ttfbMs"].is_u64());
    assert!(wire["timing"]["totalMs"].is_u64());
    assert!(wire["size"]["bodyBytes"].is_u64());
    assert!(wire["size"]["headersBytes"].is_u64());
    assert_eq!(wire["contentType"], "text/plain");
    assert_eq!(wire["body"]["kind"], "text");
    assert_eq!(wire["body"]["encoding"], "utf8");
    assert_eq!(wire["body"]["preview"], "accepted");
    assert_eq!(wire["body"]["previewTruncated"], false);
    assert_eq!(wire["body"]["totalBytes"], 8);
    assert!(wire["receivedAt"].is_u64());

    release(&state, "qa-exec");
}

#[tokio::test]
async fn multibyte_body_chunks_reassemble_from_byte_offsets() {
    const BODY: &str = "héllo →";
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/utf8"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_string(BODY)
                .insert_header("content-type", "text/plain; charset=utf-8"),
        )
        .mount(&server)
        .await;

    let state = AppState::with_config(ExecutorConfig {
        max_body_bytes: 1024,
        preview_limit_bytes: 4,
    });
    let request_id = "qa-chunks";
    let meta = send(
        &state,
        get_input(request_id, format!("{}/utf8", server.uri())),
    )
    .await
    .expect("the request must succeed");

    assert_eq!(meta.body.kind, BodyKind::Text);
    assert_eq!(meta.body.encoding, BodyEncoding::Utf8);
    assert_eq!(meta.body.total_bytes, 10);
    assert_eq!(meta.size.body_bytes, 10);
    assert_eq!(meta.body.preview, "hél");
    assert!(meta.body.preview_truncated);

    let first = response_chunk(&state, request_id, 0, 5).expect("first chunk");
    assert_eq!(first.request_id, request_id);
    assert_eq!(first.offset, 0);
    assert_eq!(first.data, "héll");
    assert_eq!(first.data.chars().count(), 4);
    assert_eq!(first.data.len(), 5);
    assert_eq!(first.encoding, BodyEncoding::Utf8);
    assert!(!first.eof);

    let second = response_chunk(&state, request_id, 5, 5).expect("second chunk");
    assert_eq!(second.request_id, request_id);
    assert_eq!(second.offset, 5);
    assert_eq!(second.data, "o →");
    assert_eq!(second.encoding, BodyEncoding::Utf8);
    assert!(second.eof);
    assert_eq!(format!("{}{}", first.data, second.data), BODY);

    let past_end = response_chunk(&state, request_id, 10, 5).expect("past-end chunk");
    assert_eq!(past_end.data, "");
    assert!(past_end.eof);

    let first_wire = serde_json::to_value(&first).expect("BodyChunk must serialize");
    assert_eq!(first_wire["requestId"], request_id);
    assert_eq!(first_wire["offset"], 0);
    assert_eq!(first_wire["data"], "héll");
    assert_eq!(first_wire["encoding"], "utf8");
    assert_eq!(first_wire["eof"], false);

    release(&state, request_id);
}

#[tokio::test]
async fn cached_body_is_saved_read_back_deleted_and_released() {
    const BODY: &str = "saved ✓";
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/save"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_string(BODY)
                .insert_header("content-type", "text/plain; charset=utf-8"),
        )
        .mount(&server)
        .await;

    let state = AppState::new();
    let request_id = "qa-save";
    let meta = send(
        &state,
        get_input(request_id, format!("{}/save", server.uri())),
    )
    .await
    .expect("the request must succeed");
    assert_eq!(meta.body.total_bytes, 9);

    let temp = TempBody::unique();
    let temp_path = temp.path_string();
    let saved = save_response(&state, request_id, &temp_path)
        .await
        .expect("the cached body must save");
    assert_eq!(saved.path, temp_path);
    assert_eq!(saved.bytes, 9);

    let written = tokio::fs::read(&temp.0)
        .await
        .expect("the saved file must exist");
    assert_eq!(written, BODY.as_bytes());

    let saved_wire = serde_json::to_value(&saved).expect("SavedResponse must serialize");
    assert_eq!(saved_wire["path"], temp_path);
    assert_eq!(saved_wire["bytes"], 9);

    std::fs::remove_file(&temp.0).expect("the temp file must be removable");
    assert!(!temp.0.exists());

    release(&state, request_id);

    let missing = response_chunk(&state, request_id, 0, 16).expect_err("released body is gone");
    assert_eq!(missing.code, ErrorCode::NotFound);
    let error_wire = serde_json::to_value(&missing).expect("FerroError must serialize");
    assert_eq!(error_wire["code"], "NOT_FOUND");
    assert_eq!(error_wire["message"], "No cached response for this request");
    assert!(error_wire.get("detail").is_none());
    assert!(error_wire.get("path").is_none());

    let save_after_release = save_response(&state, request_id, &temp_path)
        .await
        .expect_err("a released body cannot be saved again");
    assert_eq!(save_after_release.code, ErrorCode::NotFound);
}

#[tokio::test]
async fn http_404_is_metadata_not_an_ipc_error() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/missing"))
        .respond_with(
            ResponseTemplate::new(404)
                .set_body_string("not here")
                .insert_header("content-type", "text/plain"),
        )
        .mount(&server)
        .await;

    let state = AppState::new();
    let request_id = "qa-404";
    let meta = send(
        &state,
        get_input(request_id, format!("{}/missing", server.uri())),
    )
    .await
    .expect("an HTTP 404 must be returned as metadata, not as an error");

    assert_eq!(meta.request_id, request_id);
    assert_eq!(meta.status, 404);
    assert_eq!(meta.status_text, "Not Found");
    assert_eq!(meta.body.kind, BodyKind::Text);
    assert_eq!(meta.body.preview, "not here");
    assert_eq!(meta.body.total_bytes, 8);
    assert!(!meta.body.preview_truncated);
    assert!(!meta.redirected);
    assert!(meta.url.ends_with("/missing"));
    assert_eq!(meta.final_url, meta.url);

    release(&state, request_id);
}
