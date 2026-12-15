//! Independent Phase 3 QA for environments, template resolution and snippets.
//!
//! These tests use only the public `ferro_api_lib` API and deliberately probe
//! seams that the implementation packets did not: HTTP/snippet parity, error
//! paths that must not leak values, unknown-field preservation in secrets and
//! per-workspace isolation of the app-local active environment.

use std::fs;
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ferro_api_lib::codegen;
use ferro_api_lib::error::ErrorCode;
use ferro_api_lib::http::client::build_request;
use ferro_api_lib::models::environment::{EnvironmentValue, TemplateVariable};
use ferro_api_lib::models::request::{
    ApiKeyLocation, AuthConfig, HttpMethod, KeyValuePair, RequestFile,
};
use ferro_api_lib::models::snippet::SnippetLanguage;
use ferro_api_lib::storage::atomic::hash_bytes;
use ferro_api_lib::storage::{EnvironmentStore, Workspace, state};
use ferro_api_lib::template::{
    SECRET_MASK, SECRET_REDACTION, SecretHandling, VariableValue, VariableValues, resolve_request,
};
use serde_json::json;

fn store(root: &Path) -> EnvironmentStore {
    EnvironmentStore::new(root).expect("environment store")
}

fn env_value(key: &str, value: &str, enabled: bool) -> EnvironmentValue {
    EnvironmentValue {
        key: key.to_owned(),
        value: value.to_owned(),
        enabled,
    }
}

fn pair(key: &str, value: &str, enabled: bool) -> KeyValuePair {
    KeyValuePair {
        key: key.to_owned(),
        value: value.to_owned(),
        enabled,
    }
}

fn values(entries: &[(&str, &str, bool)]) -> VariableValues {
    entries
        .iter()
        .map(|(name, value, secret)| {
            (
                (*name).to_owned(),
                VariableValue {
                    value: (*value).to_owned(),
                    secret: *secret,
                },
            )
        })
        .collect()
}

fn curl_url(code: &str) -> String {
    let marker = "--url '";
    let start = code.find(marker).expect("curl --url option") + marker.len();
    let rest = &code[start..];
    let end = rest.find('\'').expect("closing quote");
    rest[..end].to_owned()
}

fn curl_headers(code: &str) -> Vec<(String, String)> {
    let mut headers = Vec::new();
    let mut rest = code;

    while let Some(index) = rest.find("--header '") {
        let after = &rest[index + "--header '".len()..];
        let end = after.find('\'').expect("closing quote");
        let header = &after[..end];
        let (name, value) = header.split_once(": ").expect("header separator");
        headers.push((name.to_owned(), value.to_owned()));
        rest = &after[end..];
    }

    headers
}

#[tokio::test]
async fn curl_url_and_headers_match_the_http_builder() {
    let client = reqwest::Client::new();
    let mut request = RequestFile {
        method: HttpMethod::Get,
        url: "https://api.example.com/items?existing=1".to_owned(),
        ..RequestFile::default()
    };
    request.params = vec![
        pair("q", "hello%20world", true),
        pair("skip", "yes", false),
        pair("flag", "on", true),
    ];
    request.headers = vec![
        pair("X-Trace", "abc", true),
        pair("X-Disabled", "no", false),
    ];
    request.auth = AuthConfig::ApiKey {
        key: "api_key".to_owned(),
        value: "k123".to_owned(),
        location: ApiKeyLocation::Query,
    };

    let built = build_request(&client, &request, None)
        .await
        .expect("http request");
    let generated = codegen::generate(
        &request,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        false,
    )
    .expect("snippet")
    .code;

    assert_eq!(curl_url(&generated), built.url.as_str());
    assert!(curl_url(&generated).contains("existing=1&q=hello%20world&flag=on&api_key=k123"));

    let expected = curl_headers(&generated);
    assert_eq!(expected.len(), built.request.headers().len());
    for (name, value) in expected {
        let header = built
            .request
            .headers()
            .get(name.as_str())
            .unwrap_or_else(|| panic!("missing header {name}"));
        assert_eq!(header.to_str().expect("header text"), value);
    }
}

#[tokio::test]
async fn explicit_authorization_headers_suppress_api_key_query_auth_in_both_paths() {
    let client = reqwest::Client::new();
    let mut request = RequestFile {
        method: HttpMethod::Get,
        url: "https://api.example.com/items".to_owned(),
        ..RequestFile::default()
    };
    request.params = vec![pair("q", "1", true)];
    request.headers = vec![pair("Authorization", "Bearer literal-token", true)];
    request.auth = AuthConfig::ApiKey {
        key: "api_key".to_owned(),
        value: "k123".to_owned(),
        location: ApiKeyLocation::Query,
    };

    let built = build_request(&client, &request, None)
        .await
        .expect("http request");
    let generated = codegen::generate(
        &request,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        false,
    )
    .expect("snippet")
    .code;

    assert!(!built.url.as_str().contains("api_key"));
    assert!(!generated.contains("api_key"));
    assert_eq!(curl_url(&generated), built.url.as_str());
    assert!(generated.contains("--header 'Authorization: Bearer literal-token'"));
}

#[test]
fn list_reports_malformed_files_with_a_path_and_no_values() {
    let root = tempfile::tempdir().expect("workspace");
    let store = store(root.path());
    store.create("dev").expect("create dev");
    store.create("prod").expect("create prod");

    fs::write(
        store.directory().join("prod.json"),
        b"{\n  \"version\": 1,\n  \"values\": \"not-a-list-leak-me\"\n}\n",
    )
    .expect("corrupt prod");

    let error = store.list().expect_err("list must fail");
    assert_eq!(error.code, ErrorCode::Parse);
    let path = error.path.as_deref().unwrap_or_default();
    assert!(
        path.ends_with("prod.json") || path.contains("prod.json"),
        "unexpected error path: {path}"
    );
    let rendered = format!("{error:?}");
    assert!(!rendered.contains("leak-me"), "error leaked file content");
}

#[test]
fn secret_file_errors_point_at_the_secret_path_and_never_leak_values() {
    let root = tempfile::tempdir().expect("workspace");
    let store = store(root.path());
    store.create("dev").expect("create dev");
    let loaded = store.load("dev").expect("load");
    store
        .save(
            "dev",
            &[env_value("baseUrl", "https://api.test", true)],
            &[env_value("token", "s3cr3t-value", true)],
            &loaded.hash,
            None,
            false,
        )
        .expect("save");

    fs::write(
        store.directory().join("dev.secrets.json"),
        b"{\n  \"version\": 1,\n  \"values\": [\n    {\"key\": \"token\", \"value\": \"s3cr3t-value\", \"enabled\": \"maybe\"}\n  ]\n}\n",
    )
    .expect("corrupt secrets");

    let error = store.load("dev").expect_err("load must fail");
    assert_eq!(error.code, ErrorCode::Parse);
    let path = error.path.as_deref().unwrap_or_default();
    assert!(
        path.contains("dev.secrets.json"),
        "unexpected error path: {path}"
    );
    let rendered = format!("{error:?}");
    assert!(!rendered.contains("s3cr3t-value"), "error leaked a secret");
}

#[test]
fn secrets_preserve_unknown_fields_and_hash_the_raw_bytes() {
    let root = tempfile::tempdir().expect("workspace");
    let store = store(root.path());
    store.create("dev").expect("create dev");

    let original = b"{\n  \"version\": 1,\n  \"future\": {\n    \"keep\": true\n  },\n  \"values\": [\n    {\n      \"key\": \"token\",\n      \"value\": \"abc\",\n      \"enabled\": true\n    }\n  ]\n}\n";
    fs::write(store.directory().join("dev.secrets.json"), original).expect("secrets file");

    let loaded = store.load("dev").expect("load");
    assert_eq!(
        loaded.secret_hash.as_deref(),
        Some(hash_bytes(original).as_str())
    );

    let saved = store
        .save(
            "dev",
            &[],
            &[env_value("token", "abc", true)],
            &loaded.hash,
            loaded.secret_hash.as_deref(),
            false,
        )
        .expect("save");

    let secret_path = store.directory().join("dev.secrets.json");
    let bytes = fs::read(&secret_path).expect("secret bytes");
    assert_eq!(
        saved.secret_hash.as_deref(),
        Some(hash_bytes(&bytes).as_str())
    );

    let parsed: serde_json::Value = serde_json::from_slice(&bytes).expect("valid json");
    assert_eq!(parsed["future"], json!({ "keep": true }));
    assert_eq!(parsed["values"][0]["key"], json!("token"));

    let text = String::from_utf8(bytes).expect("utf8");
    assert!(!text.contains('\r'), "canonical bytes must use LF");
    assert!(
        text.ends_with("}\n"),
        "canonical bytes need one trailing newline"
    );
    assert!(
        text.starts_with("{\n  \"version\": 1,\n  \"values\": ["),
        "unexpected canonical start: {text}"
    );
}

#[test]
fn save_conflicts_when_the_secrets_file_vanished_and_force_recreates_it() {
    let root = tempfile::tempdir().expect("workspace");
    let store = store(root.path());
    store.create("dev").expect("create dev");
    let loaded = store.load("dev").expect("load");
    let saved = store
        .save(
            "dev",
            &[env_value("baseUrl", "https://api.test", true)],
            &[env_value("token", "abc", true)],
            &loaded.hash,
            None,
            false,
        )
        .expect("save");

    let public_path = store.directory().join("dev.json");
    let secret_path = store.directory().join("dev.secrets.json");
    let public_before = fs::read(&public_path).expect("public bytes");
    fs::remove_file(&secret_path).expect("remove secrets");

    let error = store
        .save(
            "dev",
            &[env_value("baseUrl", "https://changed.test", true)],
            &[env_value("token", "abc", true)],
            &saved.hash,
            saved.secret_hash.as_deref(),
            false,
        )
        .expect_err("stale secret hash must conflict");
    assert_eq!(error.code, ErrorCode::Conflict);
    assert!(error.message.contains("Environment changed on disk"));
    assert_eq!(fs::read(&public_path).expect("public bytes"), public_before);
    assert!(!secret_path.exists());

    let forced = store
        .save(
            "dev",
            &[env_value("baseUrl", "https://changed.test", true)],
            &[env_value("token", "abc", true)],
            &saved.hash,
            saved.secret_hash.as_deref(),
            true,
        )
        .expect("forced save");
    assert!(secret_path.exists());
    assert_eq!(
        forced.secret_hash.as_deref(),
        Some(hash_bytes(&fs::read(&secret_path).expect("secret bytes")).as_str())
    );
    assert_eq!(forced.values[0].value, "https://changed.test");
}

#[test]
fn active_environment_is_scoped_to_each_workspace_root() {
    let first_root = tempfile::tempdir().expect("first workspace");
    let second_root = tempfile::tempdir().expect("second workspace");
    let config = tempfile::tempdir().expect("config");

    let (first, _) =
        Workspace::open_with_config(first_root.path(), |_| {}, Some(config.path())).expect("open");
    let (second, _) =
        Workspace::open_with_config(second_root.path(), |_| {}, Some(config.path())).expect("open");

    first
        .environment_store()
        .expect("store")
        .create("alpha")
        .expect("create alpha");
    second
        .environment_store()
        .expect("store")
        .create("beta")
        .expect("create beta");

    first
        .activate_environment(Some("alpha"))
        .expect("activate alpha");
    second
        .activate_environment(Some("beta"))
        .expect("activate beta");

    assert_eq!(
        first.list_environments().expect("list").active.as_deref(),
        Some("alpha")
    );
    assert_eq!(
        second.list_environments().expect("list").active.as_deref(),
        Some("beta")
    );

    let first_key = first.files().guard().display_root();
    let second_key = second.files().guard().display_root();
    assert_eq!(
        state::active_environment(config.path(), &first_key),
        Some("alpha".to_owned())
    );
    assert_eq!(
        state::active_environment(config.path(), &second_key),
        Some("beta".to_owned())
    );

    first.activate_environment(None).expect("clear alpha");
    assert_eq!(first.list_environments().expect("list").active, None);
    assert_eq!(
        second.list_environments().expect("list").active.as_deref(),
        Some("beta")
    );

    first.delete_environment("alpha").expect("delete alpha");
    assert_eq!(
        second.list_environments().expect("list").active.as_deref(),
        Some("beta")
    );
}

#[test]
fn template_masks_and_snippets_redact_without_leaking_the_secret() {
    let mut request = RequestFile {
        method: HttpMethod::Get,
        url: "{{base}}/items".to_owned(),
        ..RequestFile::default()
    };
    request.headers = vec![pair("Authorization", "Bearer {{token}}", true)];

    let values = values(&[
        ("base", "https://api.test", false),
        ("token", "s3cr3t-value", true),
    ]);

    let masked = resolve_request(&request, &values, SecretHandling::Mask);
    assert_eq!(masked.request.url, "https://api.test/items");
    assert_eq!(
        masked.request.headers[0].value,
        format!("Bearer {SECRET_MASK}")
    );
    assert_eq!(
        masked.used,
        vec![
            TemplateVariable {
                name: "base".to_owned(),
                secret: false
            },
            TemplateVariable {
                name: "token".to_owned(),
                secret: true
            }
        ]
    );

    let redacted =
        codegen::generate(&request, SnippetLanguage::Curl, &values, true).expect("snippet");
    assert!(redacted.code.contains(SECRET_REDACTION));
    assert!(!redacted.code.contains("s3cr3t-value"));

    let plain =
        codegen::generate(&request, SnippetLanguage::Curl, &values, false).expect("snippet");
    assert!(plain.code.contains("Bearer s3cr3t-value"));
    assert!(!plain.code.contains(SECRET_REDACTION));
    assert_eq!(plain.used, redacted.used);
    assert_eq!(plain.missing, redacted.missing);
}

#[test]
fn basic_password_is_redacted_but_the_username_and_base64_length_stay_valid() {
    let mut request = RequestFile {
        method: HttpMethod::Get,
        url: "https://api.example.com".to_owned(),
        ..RequestFile::default()
    };
    request.auth = AuthConfig::Basic {
        username: "ferro".to_owned(),
        password: "hunter2".to_owned(),
    };

    let generated = codegen::generate(
        &request,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        true,
    )
    .expect("snippet")
    .code;

    assert!(generated.contains("Authorization: Basic "));
    assert!(!generated.contains("hunter2"));

    let encoded = generated
        .split("Authorization: Basic ")
        .nth(1)
        .and_then(|rest| rest.split('\'').next())
        .expect("base64 credential");
    let decoded = STANDARD.decode(encoded).expect("valid base64");
    assert_eq!(
        String::from_utf8(decoded).expect("utf8"),
        "ferro:<REDACTED>"
    );
}
