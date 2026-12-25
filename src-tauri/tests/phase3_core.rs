//! Black-box tests for the Phase 3 environment, template and snippet layer.
//!
//! Every test owns its temporary directories and uses only the public
//! `ferro_api_lib` API. No Tauri application is needed.

use std::fs;
use std::path::{Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ferro_api_lib::codegen;
use ferro_api_lib::error::{ErrorCode, FerroError};
use ferro_api_lib::models::environment::{EnvironmentValue, TemplateVariable};
use ferro_api_lib::models::request::{
    ApiKeyLocation, AuthConfig, HttpMethod, KeyValuePair, MultipartField, MultipartFieldKind,
    RequestBody, RequestFile, RequestSettings,
};
use ferro_api_lib::models::snippet::SnippetLanguage;
use ferro_api_lib::storage::atomic::hash_bytes;
use ferro_api_lib::storage::{
    EnvironmentStore, MAX_ENVIRONMENT_FILE_BYTES, Workspace, environment_name_from_file_name,
    sanitize_environment_name, state,
};
use ferro_api_lib::template::{
    ResolvedRequest, SecretHandling, VariableValue, VariableValues, resolve_request,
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

fn pair(key: &str, value: &str) -> KeyValuePair {
    KeyValuePair {
        key: key.to_owned(),
        value: value.to_owned(),
        enabled: true,
    }
}

fn assert_code<T: std::fmt::Debug>(result: Result<T, FerroError>, code: ErrorCode) {
    let error = result.expect_err("expected an error");
    assert_eq!(error.code, code, "unexpected error: {error:?}");
}

fn environment_bytes(store: &EnvironmentStore, name: &str) -> Vec<u8> {
    fs::read(store.directory().join(name)).expect("environment bytes")
}

fn no_temporary_files(directory: &Path) {
    let leftovers: Vec<PathBuf> = fs::read_dir(directory)
        .expect("read environments")
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(".tmp"))
        })
        .collect();
    assert!(leftovers.is_empty(), "temporary files left: {leftovers:?}");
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

fn variable(name: &str, secret: bool) -> TemplateVariable {
    TemplateVariable {
        name: name.to_owned(),
        secret,
    }
}

fn json_request() -> RequestFile {
    let mut request = RequestFile {
        method: HttpMethod::Post,
        url: "https://api.example.com/items".to_owned(),
        ..RequestFile::default()
    };
    request.params = vec![pair("q", "1")];
    request.body = RequestBody::Json {
        raw: "{\"name\":\"Ferro\"}".to_owned(),
    };
    request
}

fn generated(
    request: &RequestFile,
    language: SnippetLanguage,
    values: &VariableValues,
    redact: bool,
) -> String {
    codegen::generate(request, language, values, redact)
        .expect("snippet")
        .code
}

#[test]
fn environment_names_strip_one_suffix_and_reject_secret_names() {
    assert_eq!(
        sanitize_environment_name("  dev.json  ").expect("valid"),
        "dev"
    );
    assert_eq!(
        sanitize_environment_name("dev.JSON").expect("case-insensitive"),
        "dev"
    );
    assert_eq!(
        sanitize_environment_name("dev.json.json").expect("one suffix"),
        "dev.json"
    );
    assert_eq!(
        sanitize_environment_name("staging").expect("plain"),
        "staging"
    );

    for name in [
        "",
        ".hidden",
        "CON",
        "name.",
        "bad/name",
        "bad:name",
        "bad<name",
        "dev.secrets",
        "dev.secrets.json",
        "DEV.SECRETS.JSON",
    ] {
        let error = sanitize_environment_name(name).expect_err("invalid name");
        assert_eq!(error.code, ErrorCode::InvalidInput, "name: {name}");
    }
    let error = sanitize_environment_name(&"x".repeat(121)).expect_err("too long");
    assert_eq!(error.code, ErrorCode::InvalidInput);

    assert_eq!(
        environment_name_from_file_name("Staging.json"),
        Some("Staging".to_owned())
    );
    assert_eq!(
        environment_name_from_file_name("Staging.JSON"),
        Some("Staging".to_owned())
    );
    for file_name in [
        ".hidden.json",
        ".tmpA1b2.json",
        "notes.txt",
        "Staging.secrets.json",
        "Staging.SECRETS.JSON",
        "CON.json",
        "bad name?.json",
    ] {
        assert_eq!(
            environment_name_from_file_name(file_name),
            None,
            "file: {file_name}"
        );
    }
}

#[test]
fn create_writes_canonical_bytes_lazily_and_never_overwrites() {
    let directory = tempfile::tempdir().expect("workspace");
    let store = store(directory.path());
    let environments = store.directory();
    assert!(!environments.exists());

    let created = store.create("Dev").expect("create");
    assert_eq!(created.name, "Dev");
    assert!(created.values.is_empty());
    assert!(created.secrets.is_empty());
    assert_eq!(created.secret_hash, None);
    assert_eq!(
        created.hash,
        hash_bytes(&environment_bytes(&store, "Dev.json"))
    );
    assert!(created.modified_at > 0);
    let path = environments.join("Dev.json");
    let bytes = fs::read(&path).expect("public bytes");
    assert_eq!(
        String::from_utf8(bytes.clone()).expect("utf-8"),
        "{\n  \"version\": 1,\n  \"values\": []\n}\n"
    );
    assert!(!bytes.starts_with(&[0xEF, 0xBB, 0xBF]));
    assert!(!bytes.windows(2).any(|window| window == b"\r\n"));
    assert!(!environments.join("Dev.secrets.json").exists());
    no_temporary_files(&environments);

    assert_code(store.create("Dev"), ErrorCode::Conflict);
    assert_code(store.create("dev.json"), ErrorCode::Conflict);
    fs::write(environments.join("Solo.secrets.json"), b"{}").expect("secret collision");
    assert_code(store.create("Solo"), ErrorCode::Conflict);
}

#[test]
fn load_splits_public_values_and_secrets_and_hashes_the_raw_bytes() {
    let directory = tempfile::tempdir().expect("workspace");
    let store = store(directory.path());
    store.create("dev").expect("create");
    let directory_path = store.directory();
    let public = "{\n  \"version\": 1,\n  \"values\": [\n    {\"key\": \"baseUrl\", \"value\": \"https://api.test\", \"enabled\": true},\n    {\"key\": \"off\", \"value\": \"ignored\"},\n    {\"key\": \"off\", \"value\": \"disabled\", \"enabled\": false}\n  ],\n  \"future\": {\"nested\": [1, 2]}\n}\n";
    let secret = "{\n  \"version\": 1,\n  \"values\": [\n    {\"key\": \"token\", \"value\": \"s3cret\", \"enabled\": true}\n  ],\n  \"secretFuture\": true\n}\n";
    fs::write(directory_path.join("dev.json"), public).expect("public");
    fs::write(directory_path.join("dev.secrets.json"), secret).expect("secret");

    let loaded = store.load("dev").expect("load");
    assert_eq!(loaded.name, "dev");
    assert_eq!(loaded.hash, hash_bytes(public.as_bytes()));
    assert_eq!(
        loaded.secret_hash.as_deref(),
        Some(hash_bytes(secret.as_bytes()).as_str())
    );
    assert!(loaded.modified_at > 0);
    assert_eq!(loaded.values.len(), 3);
    assert!(loaded.values[1].enabled);
    assert_eq!(loaded.values[1].key, "off");
    assert_eq!(loaded.secrets.len(), 1);
    assert_eq!(loaded.secrets[0].key, "token");

    let (name, merged) = store.merged_enabled_values("dev").expect("merged");
    assert_eq!(name, "dev");
    assert_eq!(
        merged.get("baseUrl").map(|value| value.value.as_str()),
        Some("https://api.test")
    );
    assert_eq!(merged.get("token").map(|value| value.secret), Some(true));
    assert_eq!(
        merged.get("off").map(|value| value.value.as_str()),
        Some("ignored")
    );
}

#[test]
fn merged_values_use_the_last_enabled_duplicate_and_secrets_win() {
    let directory = tempfile::tempdir().expect("workspace");
    let store = store(directory.path());
    store.create("dev").expect("create");
    let directory_path = store.directory();
    fs::write(
        directory_path.join("dev.json"),
        "{\n  \"version\": 1,\n  \"values\": [\n    {\"key\": \"name\", \"value\": \"first\"},\n    {\"key\": \"name\", \"value\": \"second\"},\n    {\"key\": \"name\", \"value\": \"disabled-last\", \"enabled\": false}\n  ]\n}\n",
    )
    .expect("public");
    fs::write(
        directory_path.join("dev.secrets.json"),
        "{\n  \"version\": 1,\n  \"values\": [\n    {\"key\": \"name\", \"value\": \"secret\"}\n  ]\n}\n",
    )
    .expect("secret");

    let (_, merged) = store.merged_enabled_values("dev").expect("merged");
    let name = merged.get("name").expect("name");
    assert_eq!(name.value, "secret");
    assert!(name.secret);
}

#[test]
fn save_writes_canonical_bytes_and_preserves_unknown_fields() {
    let directory = tempfile::tempdir().expect("workspace");
    let store = store(directory.path());
    store.create("dev").expect("create");
    let environments = store.directory();
    let original =
        "{\n  \"version\": 1,\n  \"values\": [],\n  \"future\": {\"nested\": [1, 2]}\n}\n";
    fs::write(environments.join("dev.json"), original).expect("seed public");
    fs::write(
        environments.join("dev.secrets.json"),
        "{\n  \"version\": 1,\n  \"values\": [],\n  \"secretFuture\": true\n}\n",
    )
    .expect("seed secret");

    let loaded = store.load("dev").expect("load");
    let saved = store
        .save(
            "dev",
            &[env_value("baseUrl", "https://api.test", true)],
            &[env_value("token", "s3cret", true)],
            &loaded.hash,
            loaded.secret_hash.as_deref(),
            false,
        )
        .expect("save");
    assert_eq!(saved.values.len(), 1);
    assert_eq!(saved.secrets.len(), 1);

    let public_bytes = fs::read(environments.join("dev.json")).expect("public");
    assert_eq!(saved.hash, hash_bytes(&public_bytes));
    assert!(!public_bytes.starts_with(&[0xEF, 0xBB, 0xBF]));
    assert!(!public_bytes.windows(2).any(|window| window == b"\r\n"));
    assert!(public_bytes.ends_with(b"\n"));
    let public_json: serde_json::Value =
        serde_json::from_slice(&public_bytes).expect("public json");
    assert_eq!(public_json["future"], json!({"nested": [1, 2]}));
    assert_eq!(
        public_json["values"],
        json!([{"key": "baseUrl", "value": "https://api.test", "enabled": true}])
    );

    let secret_bytes = fs::read(environments.join("dev.secrets.json")).expect("secret");
    assert_eq!(
        saved.secret_hash.as_deref(),
        Some(hash_bytes(&secret_bytes).as_str())
    );
    let secret_json: serde_json::Value =
        serde_json::from_slice(&secret_bytes).expect("secret json");
    assert_eq!(secret_json["secretFuture"], json!(true));
    assert_eq!(
        secret_json["values"],
        json!([{"key": "token", "value": "s3cret", "enabled": true}])
    );
    no_temporary_files(&environments);
}

#[test]
fn save_detects_conflicts_for_public_and_secret_files() {
    let directory = tempfile::tempdir().expect("workspace");
    let store = store(directory.path());
    store.create("dev").expect("create");
    let environments = store.directory();

    let loaded = store.load("dev").expect("load");
    store
        .save(
            "dev",
            &[env_value("baseUrl", "https://old.test", true)],
            &[env_value("token", "old", true)],
            &loaded.hash,
            None,
            false,
        )
        .expect("first save");
    let loaded = store.load("dev").expect("reload");

    fs::write(
        environments.join("dev.json"),
        b"{\"version\":1,\"values\":[]}\n",
    )
    .expect("external public edit");
    let error = store
        .save(
            "dev",
            &[env_value("baseUrl", "https://new.test", true)],
            &[],
            &loaded.hash,
            loaded.secret_hash.as_deref(),
            false,
        )
        .expect_err("stale public save");
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(
        error.message,
        "Environment changed on disk since it was loaded"
    );

    let forced = store
        .save(
            "dev",
            &[env_value("baseUrl", "https://new.test", true)],
            &[],
            &loaded.hash,
            loaded.secret_hash.as_deref(),
            true,
        )
        .expect("force save");
    assert_eq!(forced.values[0].value, "https://new.test");

    let loaded = store.load("dev").expect("load after force");
    assert_eq!(loaded.secrets.len(), 0);
    store
        .save(
            "dev",
            &loaded.values,
            &[env_value("token", "one", true)],
            &loaded.hash,
            None,
            false,
        )
        .expect("secret save");
    let loaded = store.load("dev").expect("load with secret");
    fs::write(
        environments.join("dev.secrets.json"),
        b"{\"version\":1,\"values\":[]}\n",
    )
    .expect("external secret edit");
    let error = store
        .save(
            "dev",
            &loaded.values,
            &[env_value("token", "two", true)],
            &loaded.hash,
            loaded.secret_hash.as_deref(),
            false,
        )
        .expect_err("stale secret save");
    assert_eq!(error.code, ErrorCode::Conflict);

    fs::remove_file(environments.join("dev.secrets.json")).expect("remove secret");
    let loaded = store.load("dev").expect("load after remove");
    let error = store
        .save(
            "dev",
            &loaded.values,
            &[env_value("token", "three", true)],
            &loaded.hash,
            Some("stale-hash"),
            false,
        )
        .expect_err("missing secret with base hash");
    assert_eq!(error.code, ErrorCode::Conflict);

    assert_code(
        store.save("missing", &[], &[], "", None, false),
        ErrorCode::NotFound,
    );
}

#[test]
fn save_validates_keys_and_empty_secrets_removes_the_file() {
    let directory = tempfile::tempdir().expect("workspace");
    let store = store(directory.path());
    store.create("dev").expect("create");
    let environments = store.directory();
    let loaded = store.load("dev").expect("load");

    let saved = store
        .save(
            "dev",
            &[env_value("baseUrl", "https://api.test", true)],
            &[env_value("token", "s3cret", true)],
            &loaded.hash,
            None,
            false,
        )
        .expect("save");
    assert!(environments.join("dev.secrets.json").is_file());
    assert_eq!(saved.secrets.len(), 1);

    let saved = store
        .save(
            "dev",
            &saved.values,
            &[],
            &saved.hash,
            saved.secret_hash.as_deref(),
            false,
        )
        .expect("save without secrets");
    assert!(!environments.join("dev.secrets.json").exists());
    assert_eq!(saved.secret_hash, None);
    assert!(saved.secrets.is_empty());

    let loaded = store.load("dev").expect("load");
    for key in ["", "bad key", "1start", "a/b"] {
        assert_code(
            store.save(
                "dev",
                &[env_value(key, "value", true)],
                &[],
                &loaded.hash,
                None,
                false,
            ),
            ErrorCode::InvalidInput,
        );
    }
    assert_code(
        store.save(
            "dev",
            &[env_value(&"x".repeat(65), "value", true)],
            &[],
            &loaded.hash,
            None,
            false,
        ),
        ErrorCode::InvalidInput,
    );

    let loaded = store.load("dev").expect("load after invalid");
    store
        .save(
            "dev",
            &[env_value("a.b-c_1", "value", true)],
            &[],
            &loaded.hash,
            None,
            false,
        )
        .expect("valid key");
}

#[test]
fn load_rejects_malformed_bom_oversized_and_directory_targets() {
    let directory = tempfile::tempdir().expect("workspace");
    let store = store(directory.path());
    store.create("bad").expect("create bad");
    let environments = store.directory();
    fs::write(environments.join("bad.json"), b"{ not json").expect("bad json");
    let error = store.load("bad").expect_err("malformed");
    assert_eq!(error.code, ErrorCode::Parse);
    assert!(
        error
            .path
            .as_deref()
            .is_some_and(|path| path.ends_with("bad.json"))
    );

    store.create("bom").expect("create bom");
    let mut bom = vec![0xEF, 0xBB, 0xBF];
    bom.extend_from_slice(br#"{"version":1,"values":[]}"#);
    fs::write(environments.join("bom.json"), bom).expect("bom");
    let error = store.load("bom").expect_err("bom");
    assert_eq!(error.code, ErrorCode::Parse);
    assert!(
        error
            .path
            .as_deref()
            .is_some_and(|path| path.ends_with("bom.json"))
    );

    store.create("big").expect("create big");
    fs::write(
        environments.join("big.json"),
        vec![b'a'; MAX_ENVIRONMENT_FILE_BYTES as usize + 1],
    )
    .expect("oversized");
    assert_code(store.load("big"), ErrorCode::InvalidInput);

    fs::create_dir_all(environments.join("folder.json")).expect("directory target");
    assert_code(store.load("folder"), ErrorCode::PathNotAllowed);

    assert_code(store.load("missing"), ErrorCode::NotFound);
}

#[test]
fn list_sorts_case_insensitively_and_counts_all_values() {
    let directory = tempfile::tempdir().expect("workspace");
    let store = store(directory.path());
    assert!(store.list().expect("empty list").is_empty());

    for name in ["zeta", "Alpha", "beta"] {
        store.create(name).expect("create");
    }
    let loaded = store.load("zeta").expect("load zeta");
    store
        .save(
            "zeta",
            &[env_value("one", "1", true), env_value("two", "2", false)],
            &[env_value("secret", "s", true)],
            &loaded.hash,
            None,
            false,
        )
        .expect("save zeta");

    let environments = store.directory();
    fs::write(environments.join(".hidden.json"), b"{}").expect("hidden");
    fs::write(environments.join(".tmpA1b2.json"), b"{}").expect("temp");
    fs::write(environments.join("notes.txt"), b"notes").expect("foreign");
    fs::create_dir_all(environments.join("folder.json")).expect("folder");

    let summaries = store.list().expect("list");
    let names: Vec<&str> = summaries
        .iter()
        .map(|summary| summary.name.as_str())
        .collect();
    assert_eq!(names, vec!["Alpha", "beta", "zeta"]);
    let zeta = summaries
        .iter()
        .find(|summary| summary.name == "zeta")
        .expect("zeta summary");
    assert_eq!(zeta.value_count, 2);
    assert_eq!(zeta.secret_count, 1);
    let alpha = summaries
        .iter()
        .find(|summary| summary.name == "Alpha")
        .expect("Alpha summary");
    assert_eq!(alpha.value_count, 0);
    assert_eq!(alpha.secret_count, 0);
}

#[test]
fn delete_moves_public_and_secret_files_to_the_trash() {
    let directory = tempfile::tempdir().expect("workspace");
    let store = store(directory.path());
    store.create("dev").expect("create");
    let loaded = store.load("dev").expect("load");
    store
        .save(
            "dev",
            &[env_value("baseUrl", "https://api.test", true)],
            &[env_value("token", "s3cret", true)],
            &loaded.hash,
            None,
            false,
        )
        .expect("save");
    let environments = store.directory();
    assert!(environments.join("dev.json").is_file());
    assert!(environments.join("dev.secrets.json").is_file());

    store.delete("dev").expect("delete");
    assert!(!environments.join("dev.json").exists());
    assert!(!environments.join("dev.secrets.json").exists());
    assert!(store.list().expect("list").is_empty());
    assert_code(store.delete("dev"), ErrorCode::NotFound);

    store.create("solo").expect("create solo");
    store.delete("solo").expect("delete without secrets");
    assert!(!environments.join("solo.json").exists());
    assert_code(store.delete("missing"), ErrorCode::NotFound);
}

#[test]
fn active_environment_prefers_the_remembered_name_then_the_default() {
    let root = tempfile::tempdir().expect("workspace");
    let config = tempfile::tempdir().expect("config");
    fs::create_dir_all(root.path().join(".ferroapi")).expect("metadata");
    fs::write(
        root.path().join(".ferroapi/workspace.json"),
        "{\n  \"version\": 1,\n  \"defaultEnvironment\": \"dev\"\n}\n",
    )
    .expect("workspace metadata");
    let (workspace, _) = Workspace::open_with_config(root.path(), |_| {}, Some(config.path()))
        .expect("open workspace");
    let environment_store = workspace.environment_store().expect("store");
    environment_store.create("dev").expect("create dev");
    environment_store.create("prod").expect("create prod");

    let list = workspace.list_environments().expect("list");
    assert_eq!(list.active.as_deref(), Some("dev"));
    assert_eq!(list.default.as_deref(), Some("dev"));
    assert_eq!(workspace.default_environment(), Some("dev"));
    assert_eq!(
        workspace.active_environment().expect("active"),
        Some("dev".to_owned())
    );

    assert_eq!(
        workspace
            .activate_environment(Some("prod"))
            .expect("activate"),
        Some("prod".to_owned())
    );
    let list = workspace.list_environments().expect("list");
    assert_eq!(list.active.as_deref(), Some("prod"));
    assert_eq!(list.default.as_deref(), Some("dev"));
    let key = workspace.files().guard().display_root();
    assert_eq!(
        state::active_environment(config.path(), &key),
        Some("prod".to_owned())
    );

    assert_eq!(workspace.activate_environment(None).expect("clear"), None);
    let list = workspace.list_environments().expect("list");
    assert_eq!(list.active.as_deref(), Some("dev"));
    assert_eq!(state::active_environment(config.path(), &key), None);

    let error = workspace
        .activate_environment(Some("missing"))
        .expect_err("missing environment");
    assert_eq!(error.code, ErrorCode::NotFound);
}

#[test]
fn default_environment_is_reported_even_when_it_does_not_exist() {
    let root = tempfile::tempdir().expect("workspace");
    let config = tempfile::tempdir().expect("config");
    fs::create_dir_all(root.path().join(".ferroapi")).expect("metadata");
    fs::write(
        root.path().join(".ferroapi/workspace.json"),
        "{\n  \"version\": 1,\n  \"defaultEnvironment\": \"missing\"\n}\n",
    )
    .expect("metadata");
    let (workspace, _) =
        Workspace::open_with_config(root.path(), |_| {}, Some(config.path())).expect("open");
    workspace
        .environment_store()
        .expect("store")
        .create("other")
        .expect("create");

    let list = workspace.list_environments().expect("list");
    assert_eq!(list.active, None);
    assert_eq!(list.default.as_deref(), Some("missing"));
}

#[test]
fn deleting_the_remembered_environment_prunes_the_app_state_entry() {
    let root = tempfile::tempdir().expect("workspace");
    let config = tempfile::tempdir().expect("config");
    fs::create_dir_all(root.path().join(".ferroapi")).expect("metadata");
    fs::write(
        root.path().join(".ferroapi/workspace.json"),
        "{\n  \"version\": 1,\n  \"defaultEnvironment\": \"prod\"\n}\n",
    )
    .expect("metadata");
    let (workspace, _) =
        Workspace::open_with_config(root.path(), |_| {}, Some(config.path())).expect("open");
    let environment_store = workspace.environment_store().expect("store");
    for name in ["dev", "prod"] {
        environment_store.create(name).expect("create");
    }
    let key = workspace.files().guard().display_root();

    workspace
        .activate_environment(Some("dev"))
        .expect("activate dev");
    workspace.delete_environment("dev").expect("delete dev");
    assert_eq!(state::active_environment(config.path(), &key), None);
    let list = workspace.list_environments().expect("list");
    assert_eq!(list.active.as_deref(), Some("prod"));

    environment_store.create("dev").expect("recreate dev");
    workspace
        .activate_environment(Some("dev"))
        .expect("activate dev again");
    workspace.delete_environment("prod").expect("delete prod");
    assert_eq!(
        state::active_environment(config.path(), &key),
        Some("dev".to_owned())
    );
}

#[test]
fn app_state_preserves_active_environments_across_remember_and_clear() {
    let config = tempfile::tempdir().expect("config");
    let root = r"C:\Dev\api";
    state::remember(config.path(), root).expect("remember");
    state::set_active_environment(config.path(), root, Some("staging")).expect("activate");

    let raw = fs::read_to_string(state::state_path(config.path())).expect("state");
    let parsed: serde_json::Value = serde_json::from_str(&raw).expect("json");
    assert_eq!(parsed["lastWorkspace"], json!(root));
    assert_eq!(parsed["activeEnvironments"][root], json!("staging"));

    state::clear(config.path()).expect("clear");
    let parsed: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(state::state_path(config.path())).expect("state"))
            .expect("json");
    assert!(parsed.get("lastWorkspace").is_none());
    assert_eq!(parsed["activeEnvironments"][root], json!("staging"));

    state::set_active_environment(config.path(), root, None).expect("clear active");
    let raw = fs::read_to_string(state::state_path(config.path())).expect("state");
    assert_eq!(raw, "{\n  \"version\": 1\n}\n");
}

#[test]
fn template_resolves_every_supported_field_and_keeps_the_draft() {
    let mut request = RequestFile {
        method: HttpMethod::Post,
        url: "{{base}}/items/{{id}}".to_owned(),
        auth: AuthConfig::Basic {
            username: "{{user}}".to_owned(),
            password: "{{password}}".to_owned(),
        },
        body: RequestBody::FormUrlEncoded {
            fields: vec![
                pair("{{field}}", "{{value}}"),
                KeyValuePair {
                    key: "{{disabledField}}".to_owned(),
                    value: "{{disabledValue}}".to_owned(),
                    enabled: false,
                },
            ],
        },
        ..RequestFile::default()
    };
    request.params = vec![
        pair("{{paramKey}}", "{{paramValue}}"),
        KeyValuePair {
            key: "{{disabledParamKey}}".to_owned(),
            value: "{{disabledParamValue}}".to_owned(),
            enabled: false,
        },
    ];
    request.headers = vec![pair("{{headerKey}}", "{{headerValue}}")];
    request.settings = RequestSettings {
        timeout_ms: Some(5000),
        follow_redirects: Some(false),
    };
    request.description = Some("{{base}} description".to_owned());
    request.extra.insert("future".to_owned(), json!("{{base}}"));

    let values = values(&[
        ("base", "https://api.test", false),
        ("id", "42", false),
        ("user", "user", false),
        ("password", "pass", false),
        ("field", "f", false),
        ("value", "v", false),
        ("disabledField", "df", false),
        ("disabledValue", "dv", false),
        ("paramKey", "pk", false),
        ("paramValue", "pv", false),
        ("disabledParamKey", "dpk", false),
        ("disabledParamValue", "dpv", false),
        ("headerKey", "hk", false),
        ("headerValue", "hv", false),
    ]);
    let resolved = resolve_request(&request, &values, SecretHandling::Actual);

    assert_eq!(resolved.request.url, "https://api.test/items/42");
    assert_eq!(resolved.request.params[0].key, "pk");
    assert_eq!(resolved.request.params[0].value, "pv");
    assert_eq!(resolved.request.params[1].key, "dpk");
    assert_eq!(resolved.request.params[1].value, "dpv");
    assert_eq!(resolved.request.headers[0].key, "hk");
    assert_eq!(resolved.request.headers[0].value, "hv");
    assert_eq!(
        resolved.request.auth,
        AuthConfig::Basic {
            username: "user".to_owned(),
            password: "pass".to_owned(),
        }
    );
    assert_eq!(
        resolved.request.body,
        RequestBody::FormUrlEncoded {
            fields: vec![
                pair("f", "v"),
                KeyValuePair {
                    key: "df".to_owned(),
                    value: "dv".to_owned(),
                    enabled: false,
                },
            ]
        }
    );
    assert_eq!(resolved.request.method, HttpMethod::Post);
    assert_eq!(resolved.request.settings.timeout_ms, Some(5000));
    assert_eq!(
        resolved.request.description.as_deref(),
        Some("{{base}} description")
    );
    assert_eq!(
        resolved.request.extra.get("future"),
        Some(&json!("{{base}}"))
    );

    assert_eq!(request.url, "{{base}}/items/{{id}}");
    assert_eq!(request.headers[0].key, "{{headerKey}}");
}

#[test]
fn template_resolves_auth_and_body_variants() {
    let values = values(&[
        ("token", "t", false),
        ("user", "u", false),
        ("password", "p", false),
        ("key", "k", false),
        ("raw", "r", false),
        ("file", "f", false),
    ]);

    let mut request = RequestFile {
        url: "https://api.test/{{raw}}".to_owned(),
        auth: AuthConfig::Bearer {
            token: "{{token}}".to_owned(),
        },
        body: RequestBody::Json {
            raw: "{\"a\":\"{{raw}}\"}".to_owned(),
        },
        ..RequestFile::default()
    };
    let resolved = resolve_request(&request, &values, SecretHandling::Actual);
    assert_eq!(
        resolved.request.auth,
        AuthConfig::Bearer {
            token: "t".to_owned()
        }
    );
    assert_eq!(
        resolved.request.body,
        RequestBody::Json {
            raw: "{\"a\":\"r\"}".to_owned()
        }
    );

    request.auth = AuthConfig::Bearer {
        token: "{{token}}".to_owned(),
    };
    request.body = RequestBody::Text {
        raw: "{{raw}}".to_owned(),
    };
    assert_eq!(
        resolve_request(&request, &values, SecretHandling::Actual)
            .request
            .body,
        RequestBody::Text {
            raw: "r".to_owned()
        }
    );
    request.body = RequestBody::Xml {
        raw: "<v>{{raw}}</v>".to_owned(),
    };
    assert_eq!(
        resolve_request(&request, &values, SecretHandling::Actual)
            .request
            .body,
        RequestBody::Xml {
            raw: "<v>r</v>".to_owned()
        }
    );

    request.auth = AuthConfig::ApiKey {
        key: "{{key}}".to_owned(),
        value: "{{token}}".to_owned(),
        location: ApiKeyLocation::Query,
    };
    let resolved = resolve_request(&request, &values, SecretHandling::Actual);
    assert_eq!(
        resolved.request.auth,
        AuthConfig::ApiKey {
            key: "k".to_owned(),
            value: "t".to_owned(),
            location: ApiKeyLocation::Query,
        }
    );

    request.body = RequestBody::Multipart {
        fields: vec![
            MultipartField {
                key: "{{key}}".to_owned(),
                value: "{{raw}}".to_owned(),
                enabled: true,
                kind: MultipartFieldKind::Text,
                file_path: None,
            },
            MultipartField {
                key: "{{key}}".to_owned(),
                value: "{{raw}}".to_owned(),
                enabled: true,
                kind: MultipartFieldKind::File,
                file_path: Some("{{file}}".to_owned()),
            },
        ],
    };
    let resolved = resolve_request(&request, &values, SecretHandling::Actual);
    let RequestBody::Multipart { fields } = &resolved.request.body else {
        panic!("expected multipart");
    };
    assert_eq!(fields[0].key, "k");
    assert_eq!(fields[0].value, "r");
    assert_eq!(fields[1].key, "{{key}}");
    assert_eq!(fields[1].value, "{{raw}}");
    assert_eq!(fields[1].file_path.as_deref(), Some("{{file}}"));

    request.body = RequestBody::Binary {
        file_path: "{{file}}".to_owned(),
    };
    let resolved = resolve_request(&request, &values, SecretHandling::Actual);
    assert_eq!(
        resolved.request.body,
        RequestBody::Binary {
            file_path: "{{file}}".to_owned()
        }
    );
}

#[test]
fn template_handles_whitespace_invalid_tokens_and_single_pass() {
    let values = values(&[
        ("name", "Ferro", false),
        ("other", "{{name}}", false),
        ("nested", "{{other}}", false),
    ]);
    let request = RequestFile {
        url: "https://api.test/{{ name }}/{{\tother\n}}/{{nested}}".to_owned(),
        ..RequestFile::default()
    };
    let resolved = resolve_request(&request, &values, SecretHandling::Actual);
    assert_eq!(
        resolved.request.url,
        "https://api.test/Ferro/{{name}}/{{other}}"
    );
    assert_eq!(
        resolved.used,
        vec![
            variable("name", false),
            variable("other", false),
            variable("nested", false),
        ]
    );
    assert!(resolved.missing.is_empty());

    let request = RequestFile {
        url: "https://api.test/{{1bad}}/{{a b}}/{{}}/{{ name".to_owned(),
        ..RequestFile::default()
    };
    let resolved = resolve_request(&request, &values, SecretHandling::Actual);
    assert_eq!(
        resolved.request.url,
        "https://api.test/{{1bad}}/{{a b}}/{{}}/{{ name"
    );
    assert!(resolved.used.is_empty());
    assert!(resolved.missing.is_empty());
}

#[test]
fn template_dedupes_used_and_missing_in_first_appearance_order() {
    let values = values(&[("a", "A", false), ("b", "B", false)]);
    let mut request = RequestFile {
        url: "https://api.test/{{b}}/{{a}}/{{b}}/{{missing2}}".to_owned(),
        ..RequestFile::default()
    };
    request.headers = vec![pair("{{a}}", "{{missing1}}/{{missing2}}/{{missing1}}")];
    let resolved = resolve_request(&request, &values, SecretHandling::Actual);
    assert_eq!(resolved.request.url, "https://api.test/B/A/B/{{missing2}}");
    assert_eq!(
        resolved.used,
        vec![variable("b", false), variable("a", false)]
    );
    assert_eq!(resolved.missing, vec!["missing2", "missing1"]);
}

#[test]
fn template_masks_secret_values_and_secret_overrides_public() {
    let values = values(&[
        ("shared", "public", false),
        ("shared", "secret", true),
        ("visible", "shown", false),
    ]);
    let request = RequestFile {
        url: "https://api.test/{{shared}}/{{visible}}/{{missing}}".to_owned(),
        ..RequestFile::default()
    };

    let masked = resolve_request(&request, &values, SecretHandling::Mask);
    assert_eq!(
        masked.request.url,
        "https://api.test/********/shown/{{missing}}"
    );
    assert_eq!(
        masked.used,
        vec![variable("shared", true), variable("visible", false)]
    );
    assert_eq!(masked.missing, vec!["missing"]);

    let actual = resolve_request(&request, &values, SecretHandling::Actual);
    assert_eq!(
        actual.request.url,
        "https://api.test/secret/shown/{{missing}}"
    );
    assert_eq!(
        actual.used,
        vec![variable("shared", true), variable("visible", false)]
    );
}

#[test]
fn snippets_match_the_contract_examples() {
    let request = json_request();
    let empty = VariableValues::new();

    let curl = generated(&request, SnippetLanguage::Curl, &empty, true);
    assert_eq!(
        curl,
        "curl --request POST \\\n  --url 'https://api.example.com/items?q=1' \\\n  --header 'Content-Type: application/json' \\\n  --data-raw '{\"name\":\"Ferro\"}'\n"
    );

    let python = generated(&request, SnippetLanguage::Python, &empty, true);
    assert_eq!(
        python,
        "import requests\n\nresponse = requests.request(\n    \"POST\",\n    \"https://api.example.com/items?q=1\",\n    headers={\n        \"Content-Type\": \"application/json\",\n    },\n    data='{\"name\":\"Ferro\"}',\n    timeout=30,\n)\n\nprint(response.status_code)\nprint(response.text)\n"
    );

    let javascript = generated(&request, SnippetLanguage::Javascript, &empty, true);
    assert_eq!(
        javascript,
        "const response = await fetch('https://api.example.com/items?q=1', {\n  method: 'POST',\n  headers: {\n    'Content-Type': 'application/json',\n  },\n  body: '{\"name\":\"Ferro\"}',\n})\n\nconsole.log(response.status, await response.text())\n"
    );
}

#[test]
fn snippets_append_query_params_and_auth_headers() {
    let mut request = RequestFile {
        method: HttpMethod::Get,
        url: "https://example.test/items?raw=a%20b".to_owned(),
        ..RequestFile::default()
    };
    request.params = vec![pair("q", "c%20d")];
    request.auth = AuthConfig::Bearer {
        token: "tok".to_owned(),
    };
    request.headers = vec![pair("Accept", "application/json")];

    let curl = generated(
        &request,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        false,
    );
    assert!(curl.contains("--url 'https://example.test/items?raw=a%20b&q=c%20d'"));
    assert!(curl.contains("--header 'Accept: application/json'"));
    assert!(curl.contains("--header 'Authorization: Bearer tok'"));

    let mut api_key_query = request.clone();
    api_key_query.auth = AuthConfig::ApiKey {
        key: "api_key".to_owned(),
        value: "k".to_owned(),
        location: ApiKeyLocation::Query,
    };
    let curl = generated(
        &api_key_query,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        false,
    );
    assert!(curl.contains("?raw=a%20b&q=c%20d&api_key=k'"));

    let mut basic = request.clone();
    basic.auth = AuthConfig::Basic {
        username: "user".to_owned(),
        password: "pass".to_owned(),
    };
    let curl = generated(&basic, SnippetLanguage::Curl, &VariableValues::new(), false);
    assert!(curl.contains("--header 'Authorization: Basic dXNlcjpwYXNz'"));

    let mut api_key_header = request.clone();
    api_key_header.auth = AuthConfig::ApiKey {
        key: "X-Api-Key".to_owned(),
        value: "k".to_owned(),
        location: ApiKeyLocation::Header,
    };
    let curl = generated(
        &api_key_header,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        false,
    );
    assert!(curl.contains("--header 'X-Api-Key: k'"));

    let mut explicit = request.clone();
    explicit.headers.push(pair("Authorization", "Custom value"));
    let curl = generated(
        &explicit,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        false,
    );
    assert!(curl.contains("--header 'Authorization: Custom value'"));
    assert!(!curl.contains("Bearer tok"));

    let mut explicit_content_type = request.clone();
    explicit_content_type
        .headers
        .push(pair("Content-Type", "application/vnd.api+json"));
    explicit_content_type.body = RequestBody::Json {
        raw: "{}".to_owned(),
    };
    let curl = generated(
        &explicit_content_type,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        false,
    );
    assert!(curl.contains("--header 'Content-Type: application/vnd.api+json'"));
    assert!(!curl.contains("--header 'Content-Type: application/json'"));
}

#[test]
fn snippets_add_the_auto_content_type_for_each_raw_body() {
    let mut request = RequestFile {
        method: HttpMethod::Post,
        url: "https://example.test/".to_owned(),
        ..RequestFile::default()
    };
    for (body, content_type) in [
        (
            RequestBody::Text {
                raw: "hello".to_owned(),
            },
            "text/plain; charset=utf-8",
        ),
        (
            RequestBody::Xml {
                raw: "<v/>".to_owned(),
            },
            "application/xml",
        ),
    ] {
        request.body = body;
        let python = generated(
            &request,
            SnippetLanguage::Python,
            &VariableValues::new(),
            false,
        );
        assert!(
            python.contains(&format!("\"Content-Type\": \"{content_type}\"")),
            "missing {content_type}: {python}"
        );
    }

    request.body = RequestBody::FormUrlEncoded {
        fields: vec![pair("a", "hello world"), pair("b", "&")],
    };
    let python = generated(
        &request,
        SnippetLanguage::Python,
        &VariableValues::new(),
        false,
    );
    assert!(python.contains("\"Content-Type\": \"application/x-www-form-urlencoded\""));
    assert!(python.contains("data='a=hello+world&b=%26'"));
}

#[test]
fn snippets_render_multipart_text_fields_without_a_content_type() {
    let mut request = RequestFile {
        method: HttpMethod::Post,
        url: "https://example.test/upload".to_owned(),
        body: RequestBody::Multipart {
            fields: vec![
                MultipartField {
                    key: "name".to_owned(),
                    value: "Ferro".to_owned(),
                    enabled: true,
                    kind: MultipartFieldKind::Text,
                    file_path: None,
                },
                MultipartField {
                    key: "note".to_owned(),
                    value: "hi".to_owned(),
                    enabled: true,
                    kind: MultipartFieldKind::Text,
                    file_path: None,
                },
                MultipartField {
                    key: "skipped".to_owned(),
                    value: "no".to_owned(),
                    enabled: false,
                    kind: MultipartFieldKind::Text,
                    file_path: None,
                },
            ],
        },
        ..RequestFile::default()
    };

    let curl = generated(
        &request,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        false,
    );
    assert_eq!(
        curl,
        "curl --request POST \\\n  --url 'https://example.test/upload' \\\n  --form 'name=Ferro' \\\n  --form 'note=hi'\n"
    );
    assert!(!curl.to_lowercase().contains("content-type"));

    let python = generated(
        &request,
        SnippetLanguage::Python,
        &VariableValues::new(),
        false,
    );
    assert_eq!(
        python,
        "import requests\n\nfiles = [\n    (\"name\", (None, \"Ferro\")),\n    (\"note\", (None, \"hi\")),\n]\n\nresponse = requests.request(\n    \"POST\",\n    \"https://example.test/upload\",\n    headers={},\n    files=files,\n    timeout=30,\n)\n\nprint(response.status_code)\nprint(response.text)\n"
    );

    let javascript = generated(
        &request,
        SnippetLanguage::Javascript,
        &VariableValues::new(),
        false,
    );
    assert_eq!(
        javascript,
        "const form = new FormData()\nform.append('name', 'Ferro')\nform.append('note', 'hi')\n\nconst response = await fetch('https://example.test/upload', {\n  method: 'POST',\n  headers: {},\n  body: form,\n})\n\nconsole.log(response.status, await response.text())\n"
    );

    request.body = RequestBody::Multipart {
        fields: vec![MultipartField {
            key: "file".to_owned(),
            value: String::new(),
            enabled: true,
            kind: MultipartFieldKind::File,
            file_path: Some("payload.bin".to_owned()),
        }],
    };
    let curl = generated(
        &request,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        false,
    );
    assert!(curl.starts_with("# Run this snippet from the workspace root."));
    assert!(curl.contains("--form 'file=@payload.bin'"));

    let python = generated(
        &request,
        SnippetLanguage::Python,
        &VariableValues::new(),
        false,
    );
    assert!(python.contains("(\"file\", open('payload.bin', 'rb'))"));

    let javascript = generated(
        &request,
        SnippetLanguage::Javascript,
        &VariableValues::new(),
        false,
    );
    assert!(
        javascript.contains("form.append('file', await readFile('payload.bin'), 'payload.bin')")
    );
}

#[test]
fn snippets_escape_quotes_and_newlines() {
    let mut request = RequestFile {
        method: HttpMethod::Post,
        url: "https://example.test/it's".to_owned(),
        body: RequestBody::Text {
            raw: "it's\nline".to_owned(),
        },
        ..RequestFile::default()
    };
    request.headers = vec![pair("X-Test", "it's")];

    let curl = generated(
        &request,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        false,
    );
    assert!(curl.contains("--url 'https://example.test/it'\\''s'"));
    assert!(curl.contains("--header 'X-Test: it'\\''s'"));
    assert!(curl.contains("--data-raw 'it'\\''s\nline'"));

    let python = generated(
        &request,
        SnippetLanguage::Python,
        &VariableValues::new(),
        false,
    );
    assert!(python.contains("\"X-Test\": \"it's\""));
    assert!(python.contains("data='it\\'s\\nline'"));

    let javascript = generated(
        &request,
        SnippetLanguage::Javascript,
        &VariableValues::new(),
        false,
    );
    assert!(javascript.contains("'X-Test': 'it\\'s'"));
    assert!(javascript.contains("body: 'it\\'s\\nline'"));
}

#[test]
fn snippets_redact_secret_values_and_literal_credentials() {
    let values = values(&[
        ("base", "https://example.test", false),
        ("token", "top-secret", true),
    ]);
    let mut request = RequestFile {
        method: HttpMethod::Post,
        url: "{{base}}/items?token={{token}}".to_owned(),
        auth: AuthConfig::Bearer {
            token: "{{token}}".to_owned(),
        },
        body: RequestBody::Text {
            raw: "body={{token}}".to_owned(),
        },
        ..RequestFile::default()
    };
    request.headers = vec![pair("X-Secret", "{{token}}")];

    let redacted = codegen::generate(&request, SnippetLanguage::Curl, &values, true)
        .expect("redacted snippet");
    assert!(redacted.redacted);
    assert!(!redacted.code.contains("top-secret"));
    assert!(redacted.code.contains("token=<REDACTED>"));
    assert!(redacted.code.contains("--header 'X-Secret: <REDACTED>'"));
    assert!(
        redacted
            .code
            .contains("--header 'Authorization: Bearer <REDACTED>'")
    );
    assert!(redacted.code.contains("--data-raw 'body=<REDACTED>'"));
    assert_eq!(
        redacted.used,
        vec![variable("base", false), variable("token", true)]
    );
    assert!(redacted.missing.is_empty());

    let unredacted =
        codegen::generate(&request, SnippetLanguage::Curl, &values, false).expect("plain snippet");
    assert!(!unredacted.redacted);
    assert!(unredacted.code.contains("top-secret"));
    assert!(!unredacted.code.contains("<REDACTED>"));

    let mut literal = RequestFile {
        url: "https://example.test/".to_owned(),
        auth: AuthConfig::Bearer {
            token: "literal-secret".to_owned(),
        },
        ..RequestFile::default()
    };
    let curl = generated(
        &literal,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        true,
    );
    assert!(curl.contains("--header 'Authorization: Bearer <REDACTED>'"));
    assert!(!curl.contains("literal-secret"));

    literal.auth = AuthConfig::Basic {
        username: "user".to_owned(),
        password: "pass".to_owned(),
    };
    let curl = generated(
        &literal,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        true,
    );
    let expected = format!("Basic {}", STANDARD.encode("user:<REDACTED>"));
    assert!(curl.contains(&expected));
    assert!(!curl.contains(&STANDARD.encode("user:pass")));

    literal.auth = AuthConfig::ApiKey {
        key: "X-Api-Key".to_owned(),
        value: "key-secret".to_owned(),
        location: ApiKeyLocation::Header,
    };
    let curl = generated(
        &literal,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        true,
    );
    assert!(curl.contains("--header 'X-Api-Key: <REDACTED>'"));
    assert!(!curl.contains("key-secret"));

    literal.auth = AuthConfig::ApiKey {
        key: "api_key".to_owned(),
        value: "key-secret".to_owned(),
        location: ApiKeyLocation::Query,
    };
    let curl = generated(
        &literal,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        true,
    );
    assert!(curl.contains("?api_key=<REDACTED>'"));
    assert!(!curl.contains("key-secret"));
}

#[test]
fn snippets_redact_literal_headers_query_userinfo_and_json_credentials() {
    let mut request = RequestFile {
        method: HttpMethod::Post,
        url: "https://url-user:url-pass@example.test/items?api_key=query-secret&q=keep&token={{missing}}#access_token=fragment-secret".to_owned(),
        body: RequestBody::Json {
            raw: r#"{"name":"Ferro","password":"json-secret","nested":{"access_token":"nested-secret"},"count":1}"#.to_owned(),
        },
        ..RequestFile::default()
    };
    request.headers = vec![
        pair("Authorization", "Bearer header-secret"),
        pair("X-Api-Key", "header-api-secret"),
        pair("Accept", "application/json"),
        KeyValuePair {
            key: "X-Disabled".to_owned(),
            value: "disabled-secret".to_owned(),
            enabled: false,
        },
    ];
    let empty = VariableValues::new();
    let secrets = [
        "url-user",
        "url-pass",
        "query-secret",
        "fragment-secret",
        "header-secret",
        "header-api-secret",
        "json-secret",
        "nested-secret",
    ];

    for language in [
        SnippetLanguage::Curl,
        SnippetLanguage::Python,
        SnippetLanguage::Javascript,
    ] {
        let generated =
            codegen::generate(&request, language, &empty, true).expect("redacted snippet");
        assert!(generated.redacted, "{language:?} must report redaction");
        for secret in secrets {
            assert!(
                !generated.code.contains(secret),
                "{language:?} leaked {secret}: {}",
                generated.code
            );
        }
        assert!(generated.code.contains("<REDACTED>"));
        assert!(generated.code.contains("q=keep"));
        assert!(generated.code.contains("Ferro"));
        assert!(generated.code.contains("token={{missing}}"));
        assert!(generated.code.contains("Bearer <REDACTED>"));
        assert!(!generated.code.contains("disabled-secret"));
        assert_eq!(generated.missing, vec!["missing".to_owned()]);

        let plain = codegen::generate(&request, language, &empty, false).expect("plain snippet");
        assert!(!plain.redacted, "{language:?} must not report redaction");
        for secret in secrets {
            assert!(
                plain.code.contains(secret),
                "{language:?} plain snippet missing {secret}: {}",
                plain.code
            );
        }
        assert!(!plain.code.contains("<REDACTED>"));
    }
}

#[test]
fn snippets_redact_percent_encoded_sensitive_keys_and_pass_fields() {
    let empty = VariableValues::new();
    let languages = [
        SnippetLanguage::Curl,
        SnippetLanguage::Python,
        SnippetLanguage::Javascript,
    ];
    let request = RequestFile {
        method: HttpMethod::Post,
        url: "https://example.test/items?access%5Ftoken=encoded-secret&q=1".to_owned(),
        ..RequestFile::default()
    };
    for language in languages {
        let generated =
            codegen::generate(&request, language, &empty, true).expect("redacted query snippet");
        assert!(generated.redacted);
        assert!(!generated.code.contains("encoded-secret"));
        assert!(generated.code.contains("access%5Ftoken=<REDACTED>"));
        assert!(generated.code.contains("q=1"));
    }

    let request = RequestFile {
        method: HttpMethod::Post,
        url: "https://example.test/login".to_owned(),
        body: RequestBody::Json {
            raw: r#"{"user":"ferro","pass":"pass-secret","pw":"pw-secret"}"#.to_owned(),
        },
        ..RequestFile::default()
    };
    for language in languages {
        let generated =
            codegen::generate(&request, language, &empty, true).expect("redacted pass snippet");
        assert!(generated.redacted);
        assert!(!generated.code.contains("pass-secret"));
        assert!(!generated.code.contains("pw-secret"));
        assert!(generated.code.contains("ferro"));
        assert!(generated.code.contains(r#""pass":"<REDACTED>""#));
        assert!(generated.code.contains(r#""pw":"<REDACTED>""#));
    }
}

#[test]
fn snippets_redact_literal_form_multipart_and_graphql_credentials() {
    let empty = VariableValues::new();
    let languages = [
        SnippetLanguage::Curl,
        SnippetLanguage::Python,
        SnippetLanguage::Javascript,
    ];

    let mut form_request = RequestFile {
        method: HttpMethod::Post,
        url: "https://example.test/form".to_owned(),
        body: RequestBody::FormUrlEncoded {
            fields: vec![
                pair("username", "ferro"),
                pair("password", "form-secret"),
                pair("token", "form-token"),
            ],
        },
        ..RequestFile::default()
    };
    for language in languages {
        let generated = codegen::generate(&form_request, language, &empty, true)
            .expect("redacted form snippet");
        assert!(generated.redacted);
        assert!(!generated.code.contains("form-secret"));
        assert!(!generated.code.contains("form-token"));
        assert!(generated.code.contains("username=ferro"));
        assert!(generated.code.contains("password=<REDACTED>"));
        assert!(generated.code.contains("token=<REDACTED>"));
    }

    let multipart_request = RequestFile {
        method: HttpMethod::Post,
        url: "https://example.test/upload".to_owned(),
        body: RequestBody::Multipart {
            fields: vec![
                MultipartField {
                    key: "note".to_owned(),
                    value: "hello".to_owned(),
                    enabled: true,
                    kind: MultipartFieldKind::Text,
                    file_path: None,
                },
                MultipartField {
                    key: "password".to_owned(),
                    value: "multipart-secret".to_owned(),
                    enabled: true,
                    kind: MultipartFieldKind::Text,
                    file_path: None,
                },
                MultipartField {
                    key: "file".to_owned(),
                    value: String::new(),
                    enabled: true,
                    kind: MultipartFieldKind::File,
                    file_path: Some("payload.bin".to_owned()),
                },
            ],
        },
        ..RequestFile::default()
    };
    for language in languages {
        let generated = codegen::generate(&multipart_request, language, &empty, true)
            .expect("redacted multipart snippet");
        assert!(generated.redacted);
        assert!(!generated.code.contains("multipart-secret"));
        assert!(generated.code.contains("<REDACTED>"));
        assert!(generated.code.contains("hello"));
        assert!(generated.code.contains("payload.bin"));
    }

    let graphql_request = RequestFile {
        method: HttpMethod::Post,
        url: "https://example.test/graphql".to_owned(),
        body: RequestBody::Graphql {
            query: "query Login($password: String!) { login(password: \"query-secret\", id: \"1\") { token } }"
                .to_owned(),
            variables: "{\"password\":\"variable-secret\",\"id\":\"7\",\"token\":\"variables-token\"}"
                .to_owned(),
            operation_name: "Login".to_owned(),
        },
        ..RequestFile::default()
    };
    for language in languages {
        let generated = codegen::generate(&graphql_request, language, &empty, true)
            .expect("redacted graphql snippet");
        assert!(generated.redacted);
        for secret in ["query-secret", "variable-secret", "variables-token"] {
            assert!(
                !generated.code.contains(secret),
                "{language:?} leaked {secret}: {}",
                generated.code
            );
        }
        assert!(generated.code.contains("<REDACTED>"));
        assert!(generated.code.contains("login("));
        assert!(generated.code.contains("\"id\":\"7\""));
    }

    let clean = json_request();
    let generated =
        codegen::generate(&clean, SnippetLanguage::Curl, &empty, true).expect("clean snippet");
    assert!(!generated.redacted);
    form_request.body = RequestBody::None;
    form_request.url = "https://example.test/form".to_owned();
    for language in languages {
        let ground =
            codegen::generate(&form_request, language, &empty, true).expect("clean form snippet");
        assert!(!ground.redacted);
    }
}

#[test]
fn snippets_redact_literal_text_and_xml_credentials() {
    let empty = VariableValues::new();
    let languages = [
        SnippetLanguage::Curl,
        SnippetLanguage::Python,
        SnippetLanguage::Javascript,
    ];

    let mut request = RequestFile {
        method: HttpMethod::Post,
        url: "https://example.test/raw".to_owned(),
        body: RequestBody::Text {
            raw: "user=ferro&password=text-secret&note=keep\nAuthorization: raw-header-secret"
                .to_owned(),
        },
        ..RequestFile::default()
    };
    for language in languages {
        let generated =
            codegen::generate(&request, language, &empty, true).expect("redacted text snippet");
        assert!(generated.redacted);
        assert!(!generated.code.contains("text-secret"));
        assert!(!generated.code.contains("raw-header-secret"));
        assert!(generated.code.contains("user=ferro"));
        assert!(generated.code.contains("password=<REDACTED>"));
        assert!(generated.code.contains("Authorization: <REDACTED>"));
        assert!(generated.code.contains("note=keep"));
        let plain =
            codegen::generate(&request, language, &empty, false).expect("plain text snippet");
        assert!(!plain.redacted);
        assert!(plain.code.contains("text-secret"));
    }

    request.body = RequestBody::Json {
        raw: r#"{"user":"ferro","password":"json-text-secret","token":"{{missing}}"}"#.to_owned(),
    };
    for language in languages {
        let generated = codegen::generate(&request, language, &empty, true)
            .expect("redacted json text snippet");
        assert!(generated.redacted);
        assert!(!generated.code.contains("json-text-secret"));
        assert!(generated.code.contains("\"user\":\"ferro\""));
        assert!(generated.code.contains("\"token\":\"{{missing}}\""));
    }

    request.body = RequestBody::Xml {
        raw: "<login><user>ferro</user><password>xml-secret</password><note>hello</note></login>"
            .to_owned(),
    };
    for language in languages {
        let generated =
            codegen::generate(&request, language, &empty, true).expect("redacted xml snippet");
        assert!(generated.redacted);
        assert!(!generated.code.contains("xml-secret"));
        assert!(generated.code.contains("<user>ferro</user>"));
        assert!(generated.code.contains("<password><REDACTED></password>"));
        assert!(generated.code.contains("<note>hello</note>"));
        let plain =
            codegen::generate(&request, language, &empty, false).expect("plain xml snippet");
        assert!(!plain.redacted);
        assert!(plain.code.contains("xml-secret"));
    }

    request.body = RequestBody::Xml {
        raw: "<viewer><id>1</id></viewer>".to_owned(),
    };
    let clean = codegen::generate(&request, SnippetLanguage::Curl, &empty, true)
        .expect("clean xml snippet");
    assert!(!clean.redacted);
    assert!(clean.code.contains("<viewer><id>1</id></viewer>"));
}

#[test]
fn snippets_keep_missing_tokens_and_report_them() {
    let request = RequestFile {
        method: HttpMethod::Get,
        url: "https://example.test/{{missing}}/{{other}}".to_owned(),
        ..RequestFile::default()
    };
    let generated = codegen::generate(
        &request,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        true,
    )
    .expect("snippet with missing variables");
    assert!(generated.code.contains("{{missing}}"));
    assert!(generated.code.contains("{{other}}"));
    assert_eq!(generated.missing, vec!["missing", "other"]);
    assert!(generated.used.is_empty());
}

#[test]
fn snippets_support_file_bodies_and_use_the_effective_timeout() {
    let mut request = RequestFile {
        method: HttpMethod::Post,
        url: "https://example.test/".to_owned(),
        body: RequestBody::Binary {
            file_path: "payload.bin".to_owned(),
        },
        ..RequestFile::default()
    };
    let javascript = generated(
        &request,
        SnippetLanguage::Javascript,
        &VariableValues::new(),
        false,
    );
    assert!(javascript.starts_with("// Run this snippet from the workspace root."));
    assert!(javascript.contains("await readFile('payload.bin')"));

    let curl = generated(
        &request,
        SnippetLanguage::Curl,
        &VariableValues::new(),
        false,
    );
    assert!(curl.contains("--data-binary '@payload.bin'"));

    let python = generated(
        &request,
        SnippetLanguage::Python,
        &VariableValues::new(),
        false,
    );
    assert!(python.contains("data=open('payload.bin', 'rb')"));

    request.body = RequestBody::None;
    for (timeout, expected) in [
        (None, "timeout=30,"),
        (Some(0), "timeout=0.001,"),
        (Some(500), "timeout=0.5,"),
        (Some(1500), "timeout=1.5,"),
        (Some(10_000_000), "timeout=600,"),
    ] {
        request.settings = RequestSettings {
            timeout_ms: timeout,
            follow_redirects: None,
        };
        let python = generated(
            &request,
            SnippetLanguage::Python,
            &VariableValues::new(),
            false,
        );
        assert!(python.contains(expected), "missing {expected}: {python}");
    }
}

#[test]
fn template_result_is_a_copy_and_missing_rules_match_the_contract() {
    let request = RequestFile {
        url: "https://example.test/{{name}}".to_owned(),
        ..RequestFile::default()
    };
    let values = values(&[("name", "Ferro", false)]);
    let ResolvedRequest {
        request: resolved,
        used,
        missing,
    } = resolve_request(&request, &values, SecretHandling::Mask);
    assert_eq!(resolved.url, "https://example.test/Ferro");
    assert_eq!(used, vec![variable("name", false)]);
    assert!(missing.is_empty());
    assert_eq!(request.url, "https://example.test/{{name}}");
}
