//! Black-box tests for the Phase 2 workspace storage layer.
//!
//! Every test uses its own temporary workspace. The watcher is exercised through
//! its sink callback, so no Tauri application is needed.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

use ferro_api_lib::error::ErrorCode;
use ferro_api_lib::models::request::{
    AuthConfig, HttpMethod, RequestBody, RequestFile, RequestSettings,
};
use ferro_api_lib::models::workspace::NodeKind;
use ferro_api_lib::storage::atomic::hash_bytes;
use ferro_api_lib::storage::{
    EchoSuppression, WorkspaceFiles, WorkspaceWatcher, prepare_workspace, state,
};
use serde_json::json;

fn workspace_files(root: &Path) -> WorkspaceFiles {
    WorkspaceFiles::new(root).expect("workspace files")
}

fn assert_code<T: std::fmt::Debug>(
    result: Result<T, ferro_api_lib::error::FerroError>,
    code: ErrorCode,
) {
    let error = result.expect_err("expected an error");
    assert_eq!(error.code, code, "unexpected error: {error:?}");
}

fn default_request(url: &str) -> RequestFile {
    RequestFile {
        url: url.to_owned(),
        ..RequestFile::default()
    }
}

fn folder_name(root: &Path) -> String {
    root.file_name()
        .and_then(|name| name.to_str())
        .expect("folder name")
        .to_owned()
}

fn node_names(nodes: &[ferro_api_lib::models::workspace::TreeNode]) -> Vec<&str> {
    nodes.iter().map(|node| node.name.as_str()).collect()
}

#[test]
fn open_creates_canonical_metadata_and_is_idempotent() {
    let directory = tempfile::tempdir().expect("tempdir");
    let first = prepare_workspace(directory.path()).expect("first open");
    assert!(first.initialized);
    assert_eq!(first.name, folder_name(directory.path()));
    assert_eq!(
        fs::read_to_string(directory.path().join(".ferroapi/workspace.json")).expect("metadata"),
        "{\n  \"version\": 1\n}\n"
    );
    assert_eq!(
        fs::read_to_string(directory.path().join(".ferroapi/.gitignore")).expect("gitignore"),
        "*.secrets.json\n"
    );

    let second = prepare_workspace(directory.path()).expect("second open");
    assert!(!second.initialized);
    assert_eq!(second.root, first.root);
    assert_eq!(second.name, first.name);
}

#[test]
fn open_preserves_unknown_metadata_and_uses_its_name() {
    let directory = tempfile::tempdir().expect("tempdir");
    fs::create_dir(directory.path().join(".ferroapi")).expect("metadata dir");
    let original = "{\n  \"version\": 1,\n  \"name\": \"Team API\",\n  \"defaultEnvironment\": \"dev\",\n  \"future\": { \"nested\": [1, 2] }\n}\n";
    let metadata_path = directory.path().join(".ferroapi/workspace.json");
    fs::write(&metadata_path, original).expect("metadata");

    let prepared = prepare_workspace(directory.path()).expect("open");
    assert!(!prepared.initialized);
    assert_eq!(prepared.name, "Team API");
    assert_eq!(
        fs::read_to_string(&metadata_path).expect("metadata"),
        original
    );
    assert!(directory.path().join(".ferroapi/.gitignore").is_file());
}

#[test]
fn open_rejects_invalid_metadata_json() {
    let directory = tempfile::tempdir().expect("tempdir");
    fs::create_dir(directory.path().join(".ferroapi")).expect("metadata dir");
    fs::write(
        directory.path().join(".ferroapi/workspace.json"),
        b"{ not json",
    )
    .expect("metadata");
    let error = prepare_workspace(directory.path()).expect_err("invalid metadata");
    assert_eq!(error.code, ErrorCode::Parse);
    assert!(
        error.path.is_some(),
        "the parse error must carry the metadata path"
    );
}

#[test]
fn app_state_remembers_clears_and_drops_stale_workspaces() {
    let config = tempfile::tempdir().expect("config");
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path().to_string_lossy().into_owned();

    assert_eq!(state::last_workspace(config.path()), None);
    state::remember(config.path(), &root).expect("remember");
    assert_eq!(state::last_workspace(config.path()), Some(root.clone()));
    assert_eq!(state::restore(config.path()).expect("restore"), Some(root));
    state::clear(config.path()).expect("clear");
    assert_eq!(state::last_workspace(config.path()), None);

    state::remember(config.path(), r"C:\Dev\stale-workspace").expect("remember stale");
    assert_eq!(state::restore(config.path()).expect("restore stale"), None);
    assert_eq!(state::last_workspace(config.path()), None);
}

#[test]
fn tree_prunes_sorts_and_counts_requests() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    for path in [
        "a/Q.ferro.json",
        "a/sub/y.ferro.json",
        "Alpha/keep.ferro.json",
        "B/z.ferro.json",
        "Banana.ferro.json",
        "zeta.ferro.json",
        "notes.txt",
        ".hidden/h.ferro.json",
        "node_modules/n.ferro.json",
        "target/t.ferro.json",
        "dist/d.ferro.json",
    ] {
        let path = root.join(path);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("mkdir");
        }
        fs::write(path, b"{}").expect("write");
    }
    fs::create_dir_all(root.join("empty/nested")).expect("empty dir");

    let files = workspace_files(root);
    let tree = files.tree("Test API", false).expect("tree");
    assert_eq!(tree.name, "Test API");
    assert!(Path::new(&tree.root).is_dir());
    assert!(tree.scanned_at > 0);
    assert_eq!(tree.request_count, 6);
    assert_eq!(
        node_names(&tree.nodes),
        vec!["a", "Alpha", "B", "Banana", "zeta"]
    );

    let folder_a = &tree.nodes[0];
    assert_eq!(folder_a.kind, NodeKind::Folder);
    assert_eq!(node_names(&folder_a.children), vec!["sub", "Q"]);
    assert_eq!(node_names(&folder_a.children[0].children), vec!["y"]);
    assert_eq!(tree.nodes[1].children[0].kind, NodeKind::Request);
}

#[test]
fn tree_respects_the_depth_limit() {
    let directory = tempfile::tempdir().expect("tempdir");
    let mut current = directory.path().to_path_buf();
    for _ in 0..40 {
        current = current.join("d");
        fs::create_dir(&current).expect("mkdir");
    }
    fs::write(current.join("deep.ferro.json"), b"{}").expect("write");
    fs::write(directory.path().join("shallow.ferro.json"), b"{}").expect("write");

    let files = workspace_files(directory.path());
    let tree = files.tree("Deep", false).expect("tree");
    assert_eq!(tree.request_count, 1);
    assert_eq!(node_names(&tree.nodes), vec!["shallow"]);
}

#[test]
fn save_writes_canonical_bytes_and_keeps_unknown_fields() {
    let directory = tempfile::tempdir().expect("tempdir");
    let files = workspace_files(directory.path());
    let request_path = directory.path().join("Example.ferro.json");
    fs::write(
        &request_path,
        br#"{"version":1,"method":"GET","url":"https://old.test","params":[]}"#,
    )
    .expect("seed");

    let loaded = files.load("Example.ferro.json").expect("load");
    let mut request = RequestFile {
        method: HttpMethod::Post,
        url: "https://api.test/items".to_owned(),
        auth: AuthConfig::Bearer {
            token: "secret-token".to_owned(),
        },
        body: RequestBody::Json {
            raw: "{ \"a\": 1 }".to_owned(),
        },
        settings: RequestSettings {
            timeout_ms: Some(5000),
            follow_redirects: Some(false),
        },
        description: Some("Example".to_owned()),
        ..RequestFile::default()
    };
    request.extra.insert("futureField".to_owned(), json!(true));

    let saved = files
        .save("Example.ferro.json", &request, &loaded.hash, false)
        .expect("save");
    assert!(!saved.created);
    assert_eq!(saved.name, "Example");

    let expected = "{\n  \"version\": 1,\n  \"transport\": \"http\",\n  \"method\": \"POST\",\n  \"url\": \"https://api.test/items\",\n  \"params\": [],\n  \"headers\": [],\n  \"auth\": {\n    \"type\": \"bearer\",\n    \"token\": \"secret-token\"\n  },\n  \"body\": {\n    \"type\": \"json\",\n    \"raw\": \"{ \\\"a\\\": 1 }\"\n  },\n  \"settings\": {\n    \"timeoutMs\": 5000,\n    \"followRedirects\": false\n  },\n  \"description\": \"Example\",\n  \"futureField\": true\n}\n";
    let bytes = fs::read(&request_path).expect("saved bytes");
    assert_eq!(String::from_utf8(bytes.clone()).expect("utf-8"), expected);
    assert!(!bytes.starts_with(&[0xEF, 0xBB, 0xBF]));
    assert!(!expected.contains("\r\n"));
    assert_eq!(saved.hash, hash_bytes(expected.as_bytes()));

    let reloaded = files.load("Example.ferro.json").expect("reload");
    assert_eq!(reloaded.hash, saved.hash);
    assert_eq!(
        reloaded.request.extra.get("futureField"),
        Some(&json!(true))
    );
    assert_eq!(reloaded.request.settings.timeout_ms, Some(5000));

    let leftovers: Vec<PathBuf> = fs::read_dir(directory.path())
        .expect("read dir")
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

#[test]
fn save_detects_conflicts_and_supports_force() {
    let directory = tempfile::tempdir().expect("tempdir");
    let files = workspace_files(directory.path());
    let request_path = directory.path().join("conflict.ferro.json");
    let original = "{\"version\":1,\"method\":\"GET\",\"url\":\"https://old.test\"}";
    fs::write(&request_path, original).expect("seed");
    let loaded = files.load("conflict.ferro.json").expect("load");

    let external = "{\"version\":1,\"method\":\"DELETE\",\"url\":\"https://external.test\"}";
    fs::write(&request_path, external).expect("external edit");

    let error = files
        .save(
            "conflict.ferro.json",
            &default_request("https://new.test"),
            &loaded.hash,
            false,
        )
        .expect_err("conflict");
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(error.message, "File changed on disk since it was loaded");
    assert_eq!(
        fs::read_to_string(&request_path).expect("untouched"),
        external
    );

    let saved = files
        .save(
            "conflict.ferro.json",
            &default_request("https://new.test"),
            &loaded.hash,
            true,
        )
        .expect("force save");
    assert!(!saved.created);
    let saved_request = files.load("conflict.ferro.json").expect("reload");
    assert_eq!(saved_request.request.url, "https://new.test");
    assert_eq!(saved_request.hash, saved.hash);

    assert_code(
        files.save(
            "missing.ferro.json",
            &default_request("https://new.test"),
            "",
            false,
        ),
        ErrorCode::NotFound,
    );
}

#[test]
fn load_rejects_oversized_bom_invalid_and_foreign_files() {
    let directory = tempfile::tempdir().expect("tempdir");
    let files = workspace_files(directory.path());

    let oversized = vec![b'a'; 4 * 1024 * 1024 + 1];
    fs::write(directory.path().join("big.ferro.json"), oversized).expect("big");
    assert_code(files.load("big.ferro.json"), ErrorCode::InvalidInput);

    fs::write(directory.path().join("bad.ferro.json"), b"{ not json").expect("bad");
    let error = files.load("bad.ferro.json").expect_err("invalid json");
    assert_eq!(error.code, ErrorCode::Parse);
    assert_eq!(error.path.as_deref(), Some("bad.ferro.json"));

    let mut bom = vec![0xEF, 0xBB, 0xBF];
    bom.extend_from_slice(br#"{"version":1,"method":"GET","url":"https://api.test"}"#);
    fs::write(directory.path().join("bom.ferro.json"), bom).expect("bom");
    assert_code(files.load("bom.ferro.json"), ErrorCode::Parse);

    fs::write(directory.path().join("notes.txt"), b"hello").expect("notes");
    assert_code(files.load("notes.txt"), ErrorCode::PathNotAllowed);
    assert_code(files.load("missing.ferro.json"), ErrorCode::NotFound);

    fs::create_dir(directory.path().join("folder.ferro.json")).expect("dir");
    assert_code(files.load("folder.ferro.json"), ErrorCode::PathNotAllowed);
}

#[test]
fn create_request_validates_names_and_never_overwrites() {
    let directory = tempfile::tempdir().expect("tempdir");
    let files = workspace_files(directory.path());
    files.create_folder("", "nested").expect("nested folder");
    let request = default_request("https://api.test/users");

    let created = files
        .create_request("nested", "My Request.ferro.json", &request)
        .expect("create");
    assert!(created.created);
    assert_eq!(created.path, "nested/My Request.ferro.json");
    assert_eq!(created.name, "My Request");
    assert!(
        directory
            .path()
            .join("nested/My Request.ferro.json")
            .is_file()
    );
    assert!(files.load(&created.path).is_ok());

    assert_code(
        files.create_request("nested", "My Request", &request),
        ErrorCode::Conflict,
    );
    assert_code(
        files.create_request("missing", "Request", &request),
        ErrorCode::NotFound,
    );
    assert_code(
        files.create_request("nested/My Request.ferro.json", "Request", &request),
        ErrorCode::PathNotAllowed,
    );
    for name in ["", "CON", "name.", "bad/name", "bad:name"] {
        assert_code(
            files.create_request("nested", name, &request),
            ErrorCode::InvalidInput,
        );
    }
    assert_code(
        files.create_request("nested", &"x".repeat(121), &request),
        ErrorCode::InvalidInput,
    );

    let trimmed = files
        .create_request("nested", "name ", &request)
        .expect("surrounding whitespace is sanitized");
    assert_eq!(trimmed.name, "name");
    assert_eq!(trimmed.path, "nested/name.ferro.json");

    let root_request = files
        .create_request("", "Root Request", &request)
        .expect("root request");
    assert_eq!(root_request.path, "Root Request.ferro.json");
    assert!(root_request.created);
}

#[test]
fn create_folder_and_delete_move_entries_to_the_trash() {
    let directory = tempfile::tempdir().expect("tempdir");
    let files = workspace_files(directory.path());
    let folder = files.create_folder("", "Doomed").expect("create folder");
    assert_eq!(folder.path, "Doomed");
    assert_eq!(folder.name, "Doomed");
    let request = files
        .create_request("Doomed", "inside", &default_request("https://api.test"))
        .expect("request");

    assert_code(files.create_folder("", "Doomed"), ErrorCode::Conflict);
    assert_code(files.create_folder("missing", "Child"), ErrorCode::NotFound);
    assert_code(files.create_folder("", "CON"), ErrorCode::InvalidInput);

    files.delete("Doomed").expect("delete folder");
    assert!(!directory.path().join("Doomed").exists());
    assert_code(files.load(&request.path), ErrorCode::NotFound);

    assert_code(files.delete(""), ErrorCode::PathNotAllowed);
    assert_code(files.delete(".ferroapi"), ErrorCode::PathNotAllowed);
    assert_code(files.delete("missing"), ErrorCode::NotFound);
}

#[test]
fn watcher_emits_external_changes_and_suppresses_own_saves() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = fs::canonicalize(directory.path()).expect("canonical root");
    let files = workspace_files(&root);
    let (sender, receiver) = mpsc::channel();
    let watcher = WorkspaceWatcher::start(root.clone(), files.suppression(), move |changed| {
        let _ = sender.send(changed);
    });
    std::thread::sleep(Duration::from_millis(200));

    let external_path = root.join("external.ferro.json");
    fs::write(
        &external_path,
        br#"{"version":1,"method":"GET","url":"https://external.test"}"#,
    )
    .expect("external write");

    let changed = receiver
        .recv_timeout(Duration::from_secs(10))
        .expect("external watcher event");
    assert!(
        changed
            .paths
            .iter()
            .any(|path| path == "external.ferro.json"),
        "unexpected paths: {:?}",
        changed.paths
    );
    std::thread::sleep(Duration::from_millis(700));
    assert!(
        receiver.try_recv().is_err(),
        "the external write must produce one debounced event"
    );

    let loaded = files.load("external.ferro.json").expect("load");
    let mut request = loaded.request.clone();
    request.url = "https://updated.test".to_owned();
    files
        .save("external.ferro.json", &request, &loaded.hash, false)
        .expect("save");

    match receiver.recv_timeout(Duration::from_millis(900)) {
        Err(mpsc::RecvTimeoutError::Timeout) => {}
        Ok(changed) => panic!("FerroAPI's own save emitted a change: {:?}", changed.paths),
        Err(mpsc::RecvTimeoutError::Disconnected) => panic!("watcher disconnected"),
    }
    drop(watcher);
}

#[test]
fn suppression_map_is_shared_between_writes_and_deletes() {
    let directory = tempfile::tempdir().expect("tempdir");
    let suppression = EchoSuppression::new(directory.path(), Duration::from_secs(3));
    let path = directory.path().join("request.ferro.json");
    fs::write(&path, b"content").expect("write");
    suppression.record_write("request.ferro.json", &hash_bytes(b"content"));
    assert!(suppression.is_suppressed("request.ferro.json"));
    fs::write(&path, b"external").expect("external write");
    assert!(!suppression.is_suppressed("request.ferro.json"));

    suppression.record_delete("folder");
    assert!(suppression.is_suppressed("folder"));
    assert!(suppression.is_suppressed("folder/request.ferro.json"));
    assert!(!suppression.is_suppressed("another-folder"));
}
