//! Independent black-box QA for the Phase 2 workspace storage contract.
//!
//! Every test owns a unique temporary directory and uses only the public
//! `ferro_api_lib` API. Watcher tests use an `mpsc` sink, so no Tauri
//! application is needed.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

use ferro_api_lib::error::{ErrorCode, FerroError};
use ferro_api_lib::models::request::{
    ApiKeyLocation, AuthConfig, HttpMethod, KeyValuePair, RequestBody, RequestFile, RequestSettings,
};
use ferro_api_lib::models::workspace::{NodeKind, TreeNode};
use ferro_api_lib::storage::atomic::hash_bytes;
use ferro_api_lib::storage::{WorkspaceFiles, WorkspaceGuard, WorkspaceWatcher, prepare_workspace};
use serde_json::json;

fn workspace_files(root: &Path) -> WorkspaceFiles {
    WorkspaceFiles::new(root).expect("workspace files")
}

fn assert_code<T: std::fmt::Debug>(result: Result<T, FerroError>, code: ErrorCode) {
    let error = result.expect_err("expected an error");
    assert_eq!(error.code, code, "unexpected error: {error:?}");
}

fn write_file(root: &Path, relative: &str, bytes: &[u8]) {
    let path = root.join(relative);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent folder");
    }
    fs::write(path, bytes).expect("write file");
}

fn default_request(url: &str) -> RequestFile {
    RequestFile {
        url: url.to_owned(),
        ..RequestFile::default()
    }
}

fn node_names(nodes: &[TreeNode]) -> Vec<&str> {
    nodes.iter().map(|node| node.name.as_str()).collect()
}

fn folder_name(root: &Path) -> String {
    root.file_name()
        .and_then(|name| name.to_str())
        .expect("folder name")
        .to_owned()
}

#[test]
fn guard_rejects_forbidden_paths_and_accepts_nested_paths() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    fs::create_dir_all(root.join("safe/nested")).expect("mkdir");
    fs::write(root.join("safe/nested/users.ferro.json"), b"{}").expect("write");

    let guard = WorkspaceGuard::new(root).expect("guard");
    let existing = guard
        .resolve_existing("safe/nested/users.ferro.json")
        .expect("resolve existing");
    assert!(existing.is_file());
    assert_eq!(
        existing,
        fs::canonicalize(root.join("safe/nested/users.ferro.json")).expect("canonicalize")
    );
    let new_path = guard
        .resolve_new("safe/nested/new.ferro.json")
        .expect("resolve new");
    assert_eq!(new_path, guard.root().join("safe/nested/new.ferro.json"));

    let rejected = [
        "",
        ".",
        "..",
        "a/../b",
        "a/./b",
        "/absolute.ferro.json",
        "\\absolute.ferro.json",
        "//server/share",
        "\\\\server\\share",
        "C:/drive.ferro.json",
        "C:\\drive.ferro.json",
        "C:drive.ferro.json",
        "nul\0byte",
        "control\u{7}char",
        "CON",
        "con.ferro.json",
        "folder/PRN",
        "folder/LPT9.ferro.json",
        "trailing.",
        "trailing ",
        "folder/name.",
        "folder/name ",
        ".ferroapi/workspace.json",
        ".git/config",
        "folder/.hidden/request.ferro.json",
        ".hidden.ferro.json",
        "a<b",
        "a>b",
        "a:b",
        "a\"b",
        "a|b",
        "a?b",
        "a*b",
        "back\\slash",
        "a//b",
        "a/",
    ];
    for path in rejected {
        let error = guard
            .resolve_existing(path)
            .expect_err("relative path must be rejected");
        assert_eq!(
            error.code,
            ErrorCode::PathNotAllowed,
            "resolve_existing accepted {path:?}"
        );
        let error = guard
            .resolve_new(path)
            .expect_err("relative path must be rejected");
        assert_eq!(
            error.code,
            ErrorCode::PathNotAllowed,
            "resolve_new accepted {path:?}"
        );
    }

    let files = workspace_files(root);
    fs::write(root.join("notes.txt"), b"hello").expect("notes");
    assert_code(files.load("notes.txt"), ErrorCode::PathNotAllowed);
    assert_code(
        files.save("notes.txt", &default_request("https://api.test"), "", false),
        ErrorCode::PathNotAllowed,
    );
    fs::create_dir(root.join("directory.ferro.json")).expect("directory");
    assert_code(
        files.load("directory.ferro.json"),
        ErrorCode::PathNotAllowed,
    );
}

#[test]
fn guard_rejects_symlink_escape_when_symlink_creation_is_available() {
    let directory = tempfile::tempdir().expect("tempdir");
    let outside = tempfile::tempdir().expect("outside");
    fs::write(outside.path().join("secret.ferro.json"), b"{}").expect("secret");
    let guard = WorkspaceGuard::new(directory.path()).expect("guard");

    let file_link = directory.path().join("link.ferro.json");
    let file_symlink = create_file_symlink(&outside.path().join("secret.ferro.json"), &file_link);
    if file_symlink.is_ok() {
        assert_code(
            guard.resolve_existing("link.ferro.json"),
            ErrorCode::PathNotAllowed,
        );
    }

    let dir_link = directory.path().join("linked");
    let dir_symlink = create_dir_symlink(outside.path(), &dir_link);
    if dir_symlink.is_ok() {
        assert_code(guard.resolve_existing("linked"), ErrorCode::PathNotAllowed);
        assert_code(
            guard.resolve_new("linked/new.ferro.json"),
            ErrorCode::PathNotAllowed,
        );
    }
}

#[cfg(windows)]
fn create_file_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::windows::fs::symlink_file(target, link)
}

#[cfg(unix)]
fn create_file_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(windows)]
fn create_dir_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::windows::fs::symlink_dir(target, link)
}

#[cfg(unix)]
fn create_dir_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[test]
fn save_writes_canonical_bytes_and_round_trips_unknown_fields() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let seed = br#"{"version":1,"method":"GET","url":"https://old.test","futureFlag":true,"futureObject":{"a":[1,2]}}"#;
    write_file(root, "canonical.ferro.json", seed);

    let files = workspace_files(root);
    let loaded = files.load("canonical.ferro.json").expect("load");
    assert_eq!(loaded.hash, hash_bytes(seed));
    assert_eq!(loaded.name, "canonical");

    let mut request = loaded.request.clone();
    request.method = HttpMethod::Put;
    request.url = "https://api.test/items?q=1".to_owned();
    request.params = vec![KeyValuePair {
        key: "q".to_owned(),
        value: "1".to_owned(),
        enabled: true,
    }];
    request.headers = vec![KeyValuePair {
        key: "Accept".to_owned(),
        value: "application/json".to_owned(),
        enabled: true,
    }];
    request.auth = AuthConfig::ApiKey {
        key: "X-Key".to_owned(),
        value: "secret".to_owned(),
        location: ApiKeyLocation::Header,
    };
    request.body = RequestBody::Text {
        raw: "hello\nworld".to_owned(),
    };
    request.settings = RequestSettings {
        timeout_ms: Some(1500),
        follow_redirects: Some(true),
    };
    request.description = None;

    let saved = files
        .save("canonical.ferro.json", &request, &loaded.hash, false)
        .expect("save");
    assert!(!saved.created);
    assert_eq!(saved.name, "canonical");

    let expected = r#"{
  "version": 1,
  "transport": "http",
  "method": "PUT",
  "url": "https://api.test/items?q=1",
  "params": [
    {
      "key": "q",
      "value": "1",
      "enabled": true
    }
  ],
  "headers": [
    {
      "key": "Accept",
      "value": "application/json",
      "enabled": true
    }
  ],
  "auth": {
    "type": "apiKey",
    "key": "X-Key",
    "value": "secret",
    "in": "header"
  },
  "body": {
    "type": "text",
    "raw": "hello\nworld"
  },
  "settings": {
    "timeoutMs": 1500,
    "followRedirects": true
  },
  "futureFlag": true,
  "futureObject": {
    "a": [
      1,
      2
    ]
  }
}
"#;
    let relative = "canonical.ferro.json";
    let bytes = fs::read(root.join(relative)).expect("saved bytes");
    assert_eq!(String::from_utf8(bytes.clone()).expect("utf-8"), expected);
    assert_eq!(bytes.first(), Some(&b'{'));
    assert!(!bytes.windows(2).any(|window| window == b"\r\n"));
    assert!(expected.ends_with("}\n"));
    assert!(!expected.ends_with("\n\n"));
    assert_eq!(saved.hash, hash_bytes(expected.as_bytes()));

    let entries: Vec<PathBuf> = fs::read_dir(root)
        .expect("read dir")
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .collect();
    assert_eq!(
        entries,
        vec![root.join(relative)],
        "temporary files were left behind"
    );

    let reloaded = files.load(relative).expect("reload");
    assert_eq!(reloaded.hash, saved.hash);
    assert_eq!(reloaded.request.extra.get("futureFlag"), Some(&json!(true)));
    assert_eq!(
        reloaded.request.extra.get("futureObject"),
        Some(&json!({ "a": [1, 2] }))
    );
    let resaved = files
        .save(relative, &reloaded.request, &reloaded.hash, false)
        .expect("resave");
    assert_eq!(resaved.hash, saved.hash);
    assert_eq!(
        fs::read(root.join(relative)).expect("resaved bytes"),
        expected.as_bytes()
    );
}

#[test]
fn save_detects_stale_hashes_and_rejects_invalid_files() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let relative = "conflict.ferro.json";
    let original = br#"{"version":1,"method":"GET","url":"https://old.test"}"#;
    write_file(root, relative, original);

    let files = workspace_files(root);
    let loaded = files.load(relative).expect("load");
    let external = br#"{"version":1,"method":"DELETE","url":"https://external.test"}"#;
    fs::write(root.join(relative), external).expect("external edit");

    let error = files
        .save(
            relative,
            &default_request("https://new.test"),
            &loaded.hash,
            false,
        )
        .expect_err("stale save must conflict");
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(error.message, "File changed on disk since it was loaded");
    assert_eq!(fs::read(root.join(relative)).expect("untouched"), external);

    let saved = files
        .save(
            relative,
            &default_request("https://new.test"),
            &loaded.hash,
            true,
        )
        .expect("forced save");
    assert!(!saved.created);
    let forced_bytes = fs::read(root.join(relative)).expect("forced bytes");
    assert_eq!(saved.hash, hash_bytes(&forced_bytes));
    assert_eq!(
        files.load(relative).expect("reload").request.url,
        "https://new.test"
    );

    assert_code(
        files.save(
            "missing.ferro.json",
            &default_request("https://new.test"),
            "",
            false,
        ),
        ErrorCode::NotFound,
    );

    fs::write(root.join("big.ferro.json"), vec![b'a'; 4 * 1024 * 1024 + 1]).expect("big");
    assert_code(files.load("big.ferro.json"), ErrorCode::InvalidInput);

    fs::write(root.join("invalid.ferro.json"), b"{ not json").expect("invalid");
    let error = files.load("invalid.ferro.json").expect_err("invalid json");
    assert_eq!(error.code, ErrorCode::Parse);
    assert_eq!(error.path.as_deref(), Some("invalid.ferro.json"));

    let mut bom = vec![0xEF, 0xBB, 0xBF];
    bom.extend_from_slice(br#"{"version":1,"method":"GET","url":"https://api.test"}"#);
    fs::write(root.join("bom.ferro.json"), bom).expect("bom");
    assert_code(files.load("bom.ferro.json"), ErrorCode::Parse);

    let mut oversized = default_request("https://new.test");
    oversized.body = RequestBody::Text {
        raw: "x".repeat(4 * 1024 * 1024),
    };
    let before = fs::read(root.join(relative)).expect("before oversized save");
    assert_code(
        files.save(relative, &oversized, &saved.hash, true),
        ErrorCode::InvalidInput,
    );
    assert_eq!(
        fs::read(root.join(relative)).expect("after oversized save"),
        before
    );
}

#[test]
fn create_request_strips_one_suffix_and_validates_names() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let files = workspace_files(root);
    files.create_folder("", "nested").expect("nested folder");
    let request = default_request("https://api.test/users");

    let created = files
        .create_request("nested", "Report.ferro.json", &request)
        .expect("create");
    assert!(created.created);
    assert_eq!(created.path, "nested/Report.ferro.json");
    assert_eq!(created.name, "Report");
    assert!(root.join("nested/Report.ferro.json").is_file());
    let bytes = fs::read(root.join("nested/Report.ferro.json")).expect("bytes");
    assert!(bytes.ends_with(b"\n"));
    assert!(!bytes.windows(2).any(|window| window == b"\r\n"));

    let double = files
        .create_request("nested", "Double.ferro.json.ferro.json", &request)
        .expect("double suffix");
    assert_eq!(double.path, "nested/Double.ferro.json.ferro.json");
    assert_eq!(double.name, "Double.ferro.json");
    assert_eq!(
        files.load(&double.path).expect("load double").name,
        "Double.ferro.json"
    );

    let upper = files
        .create_request("nested", "Upper.FERRO.JSON", &request)
        .expect("case-insensitive suffix");
    assert_eq!(upper.path, "nested/Upper.ferro.json");
    assert_eq!(upper.name, "Upper");

    assert_code(
        files.create_request("nested", "Report.ferro.json", &request),
        ErrorCode::Conflict,
    );
    assert_code(
        files.create_request("missing", "Report", &request),
        ErrorCode::NotFound,
    );
    for name in [
        "",
        ".hidden",
        "CON",
        "con.ferro.json",
        "name.",
        "bad/name",
        "bad:name",
    ] {
        assert_code(
            files.create_request("nested", name, &request),
            ErrorCode::InvalidInput,
        );
    }
    assert_code(
        files.create_request("nested", &"x".repeat(121), &request),
        ErrorCode::InvalidInput,
    );

    let root_request = files
        .create_request("", "Root Request", &request)
        .expect("root request");
    assert_eq!(root_request.path, "Root Request.ferro.json");
    assert_eq!(root_request.name, "Root Request");
    assert!(root_request.created);

    let top = files.create_folder("", "Top").expect("top folder");
    assert_eq!(top.path, "Top");
    assert_eq!(top.name, "Top");
    let child = files.create_folder("Top", "Child").expect("child folder");
    assert_eq!(child.path, "Top/Child");
    assert_eq!(child.name, "Child");
    assert_code(files.create_folder("", "Top"), ErrorCode::Conflict);
    assert_code(files.create_folder("Absent", "Child"), ErrorCode::NotFound);
    assert_code(files.create_folder("", "CON"), ErrorCode::InvalidInput);
    assert_code(files.create_folder("", ".hidden"), ErrorCode::InvalidInput);
}

#[test]
fn tree_skips_generated_entries_prunes_folders_sorts_and_counts() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    for path in [
        "Alpha/one.ferro.json",
        "beta/Sub/two.ferro.json",
        "beta/three.ferro.json",
        "RootReq.ferro.json",
        "zeta.ferro.json",
        ".hidden/h.ferro.json",
        ".git/g.ferro.json",
        "node_modules/n.ferro.json",
        "target/t.ferro.json",
        "Dist/d.ferro.json",
        "empty/notes.txt",
        "noise/readme.md",
        ".dotfile.ferro.json",
    ] {
        write_file(root, path, b"{}");
    }
    fs::create_dir_all(root.join("empty/nested/deep")).expect("empty folders");

    let tree = workspace_files(root).tree("QA Tree", false).expect("tree");
    assert_eq!(tree.name, "QA Tree");
    assert!(Path::new(&tree.root).is_absolute());
    assert!(Path::new(&tree.root).is_dir());
    assert!(tree.scanned_at > 0);
    assert_eq!(tree.request_count, 5);
    assert_eq!(
        node_names(&tree.nodes),
        vec!["Alpha", "beta", "RootReq", "zeta"]
    );

    let alpha = &tree.nodes[0];
    assert_eq!(alpha.path, "Alpha");
    assert_eq!(alpha.kind, NodeKind::Folder);
    assert_eq!(node_names(&alpha.children), vec!["one"]);
    assert_eq!(alpha.children[0].path, "Alpha/one.ferro.json");
    assert_eq!(alpha.children[0].kind, NodeKind::Request);
    assert!(alpha.children[0].children.is_empty());

    let beta = &tree.nodes[1];
    assert_eq!(beta.kind, NodeKind::Folder);
    assert_eq!(node_names(&beta.children), vec!["Sub", "three"]);
    assert_eq!(beta.children[0].path, "beta/Sub");
    assert_eq!(node_names(&beta.children[0].children), vec!["two"]);
    assert_eq!(beta.children[0].children[0].path, "beta/Sub/two.ferro.json");

    assert_eq!(tree.nodes[2].kind, NodeKind::Request);
    assert_eq!(tree.nodes[2].path, "RootReq.ferro.json");
    assert_eq!(tree.nodes[3].kind, NodeKind::Request);
    assert_eq!(tree.nodes[3].name, "zeta");
}

#[test]
fn tree_stops_at_the_depth_cap() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = directory.path();
    let mut current = root.to_path_buf();
    for _ in 0..36 {
        current.push("d");
        fs::create_dir(&current).expect("mkdir");
    }
    fs::write(current.join("deep.ferro.json"), b"{}").expect("deep request");
    fs::write(root.join("shallow.ferro.json"), b"{}").expect("shallow request");

    let tree = workspace_files(root).tree("Deep", false).expect("tree");
    assert_eq!(tree.request_count, 1);
    assert_eq!(node_names(&tree.nodes), vec!["shallow"]);
}

#[test]
fn watcher_emits_debounced_external_create_and_modify() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = fs::canonicalize(directory.path()).expect("canonical root");
    fs::create_dir(root.join("qa")).expect("qa folder");
    let files = workspace_files(&root);
    let (sender, receiver) = mpsc::channel();
    let watcher = WorkspaceWatcher::start(root.clone(), files.suppression(), move |changed| {
        let _ = sender.send(changed);
    });
    std::thread::sleep(Duration::from_millis(300));

    let relative = "qa/external.ferro.json";
    let path = root.join(relative);
    fs::write(
        &path,
        br#"{"version":1,"method":"GET","url":"https://external.test"}"#,
    )
    .expect("external create");
    let created = receiver
        .recv_timeout(Duration::from_secs(10))
        .expect("create event");
    assert!(
        created.paths.iter().any(|path| path == relative),
        "unexpected paths: {:?}",
        created.paths
    );
    assert!(
        created
            .paths
            .iter()
            .all(|path| !path.contains('\\') && !path.starts_with('/')),
        "paths must be workspace-relative with forward slashes: {:?}",
        created.paths
    );
    std::thread::sleep(Duration::from_millis(700));
    assert!(
        receiver.try_recv().is_err(),
        "the external create must produce one debounced event"
    );

    fs::write(
        &path,
        br#"{"version":1,"method":"POST","url":"https://external.test/v2"}"#,
    )
    .expect("external modify");
    let modified = receiver
        .recv_timeout(Duration::from_secs(10))
        .expect("modify event");
    assert!(
        modified.paths.iter().any(|path| path == relative),
        "unexpected paths: {:?}",
        modified.paths
    );
    assert!(
        modified
            .paths
            .iter()
            .all(|path| !path.contains('\\') && !path.starts_with('/')),
        "paths must be workspace-relative with forward slashes: {:?}",
        modified.paths
    );
    std::thread::sleep(Duration::from_millis(700));
    assert!(
        receiver.try_recv().is_err(),
        "the external modify must produce one debounced event"
    );

    drop(watcher);
}

#[test]
fn watcher_suppresses_storage_saves_and_stops_after_drop() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = fs::canonicalize(directory.path()).expect("canonical root");
    fs::write(
        root.join("own.ferro.json"),
        br#"{"version":1,"method":"GET","url":"https://own.test"}"#,
    )
    .expect("seed");
    let files = workspace_files(&root);
    let (sender, receiver) = mpsc::channel();
    let watcher = WorkspaceWatcher::start(root.clone(), files.suppression(), move |changed| {
        let _ = sender.send(changed);
    });
    std::thread::sleep(Duration::from_millis(300));

    let loaded = files.load("own.ferro.json").expect("load");
    let mut request = loaded.request.clone();
    request.url = "https://own.test/updated".to_owned();
    files
        .save("own.ferro.json", &request, &loaded.hash, false)
        .expect("save");

    match receiver.recv_timeout(Duration::from_secs(2)) {
        Err(mpsc::RecvTimeoutError::Timeout) => {}
        Ok(changed) => panic!("a storage save emitted {changed:?}"),
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            panic!("watcher disconnected before the suppression check")
        }
    }

    drop(watcher);
    fs::write(root.join("after-drop.ferro.json"), b"{}").expect("write after drop");
    match receiver.recv_timeout(Duration::from_millis(1500)) {
        Err(mpsc::RecvTimeoutError::Timeout) | Err(mpsc::RecvTimeoutError::Disconnected) => {}
        Ok(changed) => panic!("the watcher emitted after drop: {changed:?}"),
    }
}

#[test]
fn open_creates_canonical_metadata_once_and_falls_back_to_the_folder_name() {
    let directory = tempfile::tempdir().expect("tempdir");
    let first = prepare_workspace(directory.path()).expect("first open");
    assert!(first.initialized);
    assert_eq!(first.name, folder_name(directory.path()));
    assert!(!first.root.is_empty());

    let metadata_path = directory.path().join(".ferroapi/workspace.json");
    let gitignore_path = directory.path().join(".ferroapi/.gitignore");
    let metadata = fs::read(&metadata_path).expect("metadata");
    assert_eq!(
        String::from_utf8(metadata.clone()).expect("utf-8"),
        "{\n  \"version\": 1\n}\n"
    );
    assert_eq!(metadata.first(), Some(&b'{'));
    assert_eq!(
        fs::read_to_string(&gitignore_path).expect("gitignore"),
        "*.secrets.json\n"
    );
    assert_eq!(
        fs::read_dir(directory.path().join(".ferroapi"))
            .expect("metadata dir")
            .count(),
        2
    );

    let second = prepare_workspace(directory.path()).expect("second open");
    assert!(!second.initialized);
    assert_eq!(second.name, first.name);
    assert_eq!(fs::read(&metadata_path).expect("metadata"), metadata);
    assert_eq!(
        fs::read_to_string(&gitignore_path).expect("gitignore"),
        "*.secrets.json\n"
    );

    let empty_name = tempfile::tempdir().expect("empty name workspace");
    fs::create_dir(empty_name.path().join(".ferroapi")).expect("metadata dir");
    fs::write(
        empty_name.path().join(".ferroapi/workspace.json"),
        "{\n  \"version\": 1,\n  \"name\": \"   \"\n}\n",
    )
    .expect("metadata");
    let prepared = prepare_workspace(empty_name.path()).expect("open empty name");
    assert!(!prepared.initialized);
    assert_eq!(prepared.name, folder_name(empty_name.path()));
}

#[test]
fn open_preserves_unknown_metadata_and_reports_parse_errors_with_a_path() {
    let directory = tempfile::tempdir().expect("tempdir");
    fs::create_dir(directory.path().join(".ferroapi")).expect("metadata dir");
    let original = "{\n  \"version\": 1,\n  \"name\": \"QA Team\",\n  \"defaultEnvironment\": \"dev\",\n  \"future\": { \"nested\": [1, 2] }\n}\n";
    let metadata_path = directory.path().join(".ferroapi/workspace.json");
    fs::write(&metadata_path, original).expect("metadata");

    let prepared = prepare_workspace(directory.path()).expect("open");
    assert!(!prepared.initialized);
    assert_eq!(prepared.name, "QA Team");
    assert_eq!(
        fs::read_to_string(&metadata_path).expect("metadata"),
        original
    );
    assert!(directory.path().join(".ferroapi/.gitignore").is_file());

    let invalid = tempfile::tempdir().expect("invalid workspace");
    fs::create_dir(invalid.path().join(".ferroapi")).expect("metadata dir");
    fs::write(invalid.path().join(".ferroapi/workspace.json"), b"{ broken")
        .expect("invalid metadata");
    let error = prepare_workspace(invalid.path()).expect_err("invalid metadata");
    assert_eq!(error.code, ErrorCode::Parse);
    let path = error.path.expect("the parse error must carry a path");
    assert!(
        path.ends_with("workspace.json"),
        "unexpected error path: {path}"
    );
}

#[test]
fn delete_removes_files_and_folders_but_refuses_the_root_and_metadata() {
    let directory = tempfile::tempdir().expect("tempdir");
    let root = fs::canonicalize(directory.path()).expect("canonical root");
    prepare_workspace(&root).expect("prepare workspace");
    let files = workspace_files(&root);
    files.create_folder("", "Doomed").expect("folder");
    let nested = files
        .create_request("Doomed", "inside", &default_request("https://api.test"))
        .expect("nested request");
    files
        .create_request("", "RootReq", &default_request("https://api.test"))
        .expect("root request");

    files.delete("Doomed").expect("delete folder");
    assert!(!root.join("Doomed").exists());
    assert_code(files.load(&nested.path), ErrorCode::NotFound);

    files
        .delete("RootReq.ferro.json")
        .expect("delete root request");
    assert!(!root.join("RootReq.ferro.json").exists());

    assert_code(files.delete(""), ErrorCode::PathNotAllowed);
    assert_code(files.delete("."), ErrorCode::PathNotAllowed);
    assert_code(files.delete(".ferroapi"), ErrorCode::PathNotAllowed);
    assert_code(
        files.delete(".ferroapi/workspace.json"),
        ErrorCode::PathNotAllowed,
    );
    assert!(root.join(".ferroapi/workspace.json").is_file());
    assert_code(files.delete("missing"), ErrorCode::NotFound);
}
