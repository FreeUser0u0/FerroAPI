//! Black-box integration tests for the `ferro` CLI contract.

mod support;

use std::fs;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use support::*;

fn find_header<'a>(response: &'a Value, name: &str) -> Option<&'a str> {
    response["headers"]
        .as_array()?
        .iter()
        .find(|header| header["name"].as_str() == Some(name))
        .and_then(|header| header["value"].as_str())
}

fn reported_headers_bytes(response: &Value) -> u64 {
    response["headers"]
        .as_array()
        .expect("headers")
        .iter()
        .map(|header| {
            (header["name"].as_str().expect("name").len()
                + header["value"].as_str().expect("value").len()) as u64
        })
        .sum()
}

#[test]
fn cli_json_success_report_shape() {
    let server = TestServer::start(vec![(
        "/json",
        ResponseSpec::text(200, "{\"ok\":true}")
            .header("Content-Type", "application/json")
            .header("X-Test", "yes"),
    )]);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Demo WS", None);
    write_request(
        root,
        "requests/list.ferro.json",
        "GET",
        &format!("{}/json", server.url()),
        json!({}),
    );
    let before = snapshot(root);

    let run = run_cli(
        root,
        &[
            "run",
            "requests/list.ferro.json",
            "--workspace",
            path_arg(root),
            "--json",
        ],
    );
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    assert!(!has_ansi(&run.stdout), "JSON output must be plain");
    assert!(run.stdout.starts_with("{\n"), "expected pretty JSON");
    assert!(run.stdout.ends_with("}\n"), "expected trailing newline");
    assert_eq!(snapshot(root), before, "run must not modify the workspace");

    let report = parse_json(&run.stdout);
    assert_eq!(report["schemaVersion"], 1);
    assert_eq!(report["ok"], true);
    assert_eq!(report["workspace"], "Demo WS");
    assert_eq!(report["environment"], Value::Null);
    assert_eq!(
        report["summary"],
        json!({"total": 1, "succeeded": 1, "failed": 0})
    );

    let results = report["results"].as_array().expect("results array");
    assert_eq!(results.len(), 1);
    let result = &results[0];
    assert_eq!(result["path"], "requests/list.ferro.json");
    assert_eq!(result["name"], "list");
    assert_eq!(result["ok"], true);
    assert_eq!(result["request"]["method"], "GET");
    assert_eq!(result["request"]["url"], format!("{}/json", server.url()));
    assert!(result.get("error").is_none());

    let response = &result["response"];
    assert_eq!(response["status"], 200);
    assert_eq!(response["statusText"], "OK");
    assert_eq!(response["httpVersion"], "HTTP/1.1");
    assert_eq!(
        find_header(response, "content-type"),
        Some("application/json")
    );
    assert_eq!(find_header(response, "x-test"), Some("yes"));
    assert_eq!(response["finalUrl"], format!("{}/json", server.url()));
    assert_eq!(response["redirected"], false);
    assert!(response["timing"]["ttfbMs"].is_u64());
    assert!(response["timing"]["totalMs"].is_u64());
    assert_eq!(response["size"]["bodyBytes"], 11);
    assert_eq!(
        response["size"]["headersBytes"],
        reported_headers_bytes(response)
    );
    assert!(
        response["size"]["headersBytes"]
            .as_u64()
            .is_some_and(|bytes| bytes > 0)
    );
    assert_eq!(response["contentType"], "application/json");
    assert_eq!(
        response["body"],
        json!({
            "kind": "text",
            "encoding": "utf8",
            "preview": "{\"ok\":true}",
            "previewTruncated": false,
            "totalBytes": 11
        })
    );
    assert_eq!(response["redacted"], false);
}

#[test]
fn cli_folder_runs_in_tree_order_and_continues_after_failures() {
    let server = TestServer::start(vec![
        ("/status", ResponseSpec::text(500, "boom")),
        ("/ok", ResponseSpec::text(200, "ok")),
    ]);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Order Workspace", Some("dev"));
    write_environment(
        root,
        "dev",
        &[("baseUrl", server.url(), true)],
        &[("token", "secret-token", true)],
    );
    write_request(
        root,
        "Alpha/Sub/a.ferro.json",
        "GET",
        &format!("{}/status", server.url()),
        json!({}),
    );
    write_request(
        root,
        "Alpha/b.ferro.json",
        "GET",
        &format!("{}/ok", server.url()),
        json!({}),
    );
    write_request(
        root,
        "zeta/z.ferro.json",
        "GET",
        &format!("{}/ok", server.url()),
        json!({}),
    );
    write_text(root, "broken.ferro.json", "{ not json");
    write_request(
        root,
        "missing.ferro.json",
        "GET",
        "{{baseUrl}}/{{missing}}",
        json!({}),
    );
    write_request(
        root,
        "top.ferro.json",
        "GET",
        &format!("{}/ok", server.url()),
        json!({}),
    );
    let before = snapshot(root);

    let run = run_cli(root, &["run", ".", "--workspace", path_arg(root), "--json"]);
    assert_eq!(run.code, 1, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    assert!(!has_ansi(&run.stdout));
    assert!(
        !run.stdout.contains("secret-token"),
        "secret environment value leaked"
    );
    assert_eq!(snapshot(root), before, "run must not modify the workspace");

    let report = parse_json(&run.stdout);
    assert_eq!(report["schemaVersion"], 1);
    assert_eq!(report["ok"], false);
    assert_eq!(report["workspace"], "Order Workspace");
    assert_eq!(report["environment"], "dev");
    assert_eq!(
        report["summary"],
        json!({"total": 6, "succeeded": 3, "failed": 3})
    );
    let results = report["results"].as_array().expect("results array");
    let paths: Vec<&str> = results
        .iter()
        .map(|result| result["path"].as_str().expect("result path"))
        .collect();
    assert_eq!(
        paths,
        vec![
            "Alpha/Sub/a.ferro.json",
            "Alpha/b.ferro.json",
            "zeta/z.ferro.json",
            "broken.ferro.json",
            "missing.ferro.json",
            "top.ferro.json",
        ]
    );

    let failed_status = &results[0];
    assert_eq!(failed_status["ok"], false);
    assert_eq!(failed_status["response"]["status"], 500);
    assert_eq!(
        failed_status["response"]["statusText"],
        "Internal Server Error"
    );
    assert_eq!(failed_status["response"]["body"]["preview"], "boom");
    assert!(failed_status.get("error").is_none());

    assert_eq!(results[1]["ok"], true);
    assert_eq!(results[2]["ok"], true);

    let broken = &results[3];
    assert_eq!(broken["ok"], false);
    assert_eq!(broken["name"], "broken");
    assert!(broken.get("request").is_none());
    assert!(broken.get("response").is_none());
    assert_eq!(broken["error"]["code"], "PARSE");

    let missing = &results[4];
    assert_eq!(missing["ok"], false);
    assert!(missing.get("response").is_none());
    assert!(missing.get("request").is_some());
    assert_eq!(missing["error"]["code"], "INVALID_INPUT");
    assert_eq!(missing["error"]["message"], "Missing environment variables");
    assert_eq!(missing["error"]["detail"], "missing");

    assert_eq!(results[5]["ok"], true);
    assert_eq!(results[5]["response"]["body"]["preview"], "ok");

    let requests = server.requests();
    assert_eq!(requests.len(), 4);
    assert_eq!(
        requests
            .iter()
            .filter(|request| request.path == "/status")
            .count(),
        1
    );
    assert_eq!(
        requests
            .iter()
            .filter(|request| request.path == "/ok")
            .count(),
        3
    );
    assert!(
        requests
            .iter()
            .all(|request| !request.path.contains("missing"))
    );
}

#[test]
fn cli_fail_fast_stops_after_first_failure() {
    let server = TestServer::start(vec![
        ("/status", ResponseSpec::text(503, "busy")),
        ("/ok", ResponseSpec::text(200, "ok")),
    ]);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Fail Fast", None);
    write_request(
        root,
        "a.ferro.json",
        "GET",
        &format!("{}/status", server.url()),
        json!({}),
    );
    write_request(
        root,
        "b.ferro.json",
        "GET",
        &format!("{}/ok", server.url()),
        json!({}),
    );

    let run = run_cli(
        root,
        &[
            "run",
            ".",
            "--workspace",
            path_arg(root),
            "--fail-fast",
            "--json",
        ],
    );
    assert_eq!(run.code, 1, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    let report = parse_json(&run.stdout);
    assert_eq!(report["ok"], false);
    assert_eq!(
        report["summary"],
        json!({"total": 1, "succeeded": 0, "failed": 1})
    );
    let results = report["results"].as_array().expect("results array");
    assert_eq!(results.len(), 1);
    assert_eq!(results[0]["path"], "a.ferro.json");
    assert_eq!(results[0]["response"]["status"], 503);

    let requests = server.requests();
    assert_eq!(
        requests.len(),
        1,
        "requests after the first failure must not run"
    );
    assert_eq!(requests[0].path, "/status");
}

#[test]
fn cli_unsupported_transports_fail_as_items_and_continue() {
    let server = TestServer::start(vec![("/ok", ResponseSpec::text(200, "ok"))]);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Transports", None);
    write_request(
        root,
        "a-sse.ferro.json",
        "GET",
        &format!("{}/never", server.url()),
        json!({"transport": "sse"}),
    );
    write_request(
        root,
        "b-ws.ferro.json",
        "GET",
        "ws://example.test/socket",
        json!({"transport": "websocket"}),
    );
    write_request(
        root,
        "c-ok.ferro.json",
        "GET",
        &format!("{}/ok", server.url()),
        json!({}),
    );

    let run = run_cli(root, &["run", ".", "--workspace", path_arg(root), "--json"]);
    assert_eq!(run.code, 1, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty());
    let report = parse_json(&run.stdout);
    assert_eq!(report["ok"], false);
    assert_eq!(
        report["summary"],
        json!({"total": 3, "succeeded": 1, "failed": 2})
    );
    let results = report["results"].as_array().expect("results array");

    assert_eq!(results[0]["ok"], false);
    assert!(results[0].get("response").is_none());
    assert!(results[0].get("request").is_some());
    assert_eq!(results[0]["error"]["code"], "INVALID_INPUT");
    assert!(
        results[0]["error"]["message"]
            .as_str()
            .is_some_and(|message| message.contains("SSE"))
    );
    assert_eq!(results[0]["error"]["path"], "a-sse.ferro.json");

    assert_eq!(results[1]["ok"], false);
    assert!(results[1].get("response").is_none());
    assert_eq!(results[1]["error"]["code"], "INVALID_INPUT");
    assert!(
        results[1]["error"]["message"]
            .as_str()
            .is_some_and(|message| message.contains("WebSocket"))
    );

    assert_eq!(results[2]["ok"], true);
    assert_eq!(results[2]["response"]["body"]["preview"], "ok");

    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, "/ok");
}

#[test]
fn cli_setup_errors_exit_two_json_stdout_and_human_stderr() {
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Setup WS", None);
    write_request(
        root,
        "req.ferro.json",
        "GET",
        "http://127.0.0.1:1/never",
        json!({}),
    );
    write_text(root, "notes.txt", "notes");
    fs::create_dir_all(root.join("empty")).expect("empty folder");

    let missing_json = run_cli(
        root,
        &[
            "run",
            "missing.ferro.json",
            "--workspace",
            path_arg(root),
            "--json",
        ],
    );
    assert_eq!(missing_json.code, 2);
    assert!(missing_json.stderr.is_empty());
    assert!(!has_ansi(&missing_json.stdout));
    let error = parse_json(&missing_json.stdout);
    assert_eq!(error["schemaVersion"], 1);
    assert_eq!(error["ok"], false);
    assert_eq!(error["error"]["code"], "NOT_FOUND");
    assert!(
        error["error"]["message"]
            .as_str()
            .is_some_and(|message| !message.is_empty())
    );

    let missing_human = run_cli(
        root,
        &["run", "missing.ferro.json", "--workspace", path_arg(root)],
    );
    assert_eq!(missing_human.code, 2);
    assert!(missing_human.stdout.is_empty());
    assert!(!has_ansi(&missing_human.stderr));
    assert!(missing_human.stderr.contains("error [NOT_FOUND]"));
    assert!(
        missing_human
            .stderr
            .contains("Workspace entry was not found")
    );

    let cases = [
        (
            vec!["run", "req.ferro.json", "--var", "not-a-pair", "--json"],
            "INVALID_INPUT",
        ),
        (
            vec!["run", "req.ferro.json", "--var", "1bad=x", "--json"],
            "INVALID_INPUT",
        ),
        (
            vec!["run", "req.ferro.json", "--env", "missing", "--json"],
            "NOT_FOUND",
        ),
        (
            vec!["run", "../escape.ferro.json", "--json"],
            "PATH_NOT_ALLOWED",
        ),
        (vec!["run", "notes.txt", "--json"], "PATH_NOT_ALLOWED"),
        (vec!["run", "empty", "--json"], "NOT_FOUND"),
    ];
    for (args, expected_code) in cases {
        let mut full = args.clone();
        full.push("--workspace");
        full.push(path_arg(root));
        let run = run_cli(root, &full);
        assert_eq!(run.code, 2, "args: {args:?}, stderr: {}", run.stderr);
        assert!(run.stderr.is_empty(), "args: {args:?}");
        assert!(!has_ansi(&run.stdout), "args: {args:?}");
        let value = parse_json(&run.stdout);
        assert_eq!(value["schemaVersion"], 1, "args: {args:?}");
        assert_eq!(value["ok"], false, "args: {args:?}");
        assert_eq!(value["error"]["code"], expected_code, "args: {args:?}");
    }

    let usage = run_cli(root, &["run"]);
    assert_eq!(usage.code, 2);
    assert!(usage.stdout.is_empty());
    assert!(usage.stderr.contains("Usage:"));
    assert!(!has_ansi(&usage.stderr));

    let unknown_flag = run_cli(root, &["run", "req.ferro.json", "--bogus"]);
    assert_eq!(unknown_flag.code, 2);
    assert!(unknown_flag.stdout.is_empty());
    assert!(unknown_flag.stderr.contains("--bogus"));
    assert!(!has_ansi(&unknown_flag.stderr));

    let help = run_cli(root, &["run", "--help"]);
    assert_eq!(help.code, 0);
    assert!(help.stderr.is_empty());
    assert!(help.stdout.contains("Usage:"));
    assert!(help.stdout.contains("--fail-fast"));
    assert!(help.stdout.contains("--json"));
    assert!(!has_ansi(&help.stdout));

    let no_marker = tempfile::tempdir().expect("no marker");
    let mcp_without_workspace = run_cli(no_marker.path(), &["mcp"]);
    assert_eq!(mcp_without_workspace.code, 2);
    assert!(mcp_without_workspace.stdout.is_empty());
    assert!(
        mcp_without_workspace
            .stderr
            .contains("error [NO_WORKSPACE]")
    );
    assert!(!no_marker.path().join(".ferroapi").exists());

    let missing_workspace = no_marker.path().join("nope");
    let mcp_missing_workspace = run_cli(
        no_marker.path(),
        &["mcp", "--workspace", path_arg(&missing_workspace)],
    );
    assert_eq!(mcp_missing_workspace.code, 2);
    assert!(mcp_missing_workspace.stdout.is_empty());
    assert!(mcp_missing_workspace.stderr.contains("error ["));
    assert!(!no_marker.path().join(".ferroapi").exists());

    let malformed = tempfile::tempdir().expect("malformed workspace");
    write_text(malformed.path(), ".ferroapi/workspace.json", "{ not json");
    write_request(
        malformed.path(),
        "req.ferro.json",
        "GET",
        "http://127.0.0.1:1/never",
        json!({}),
    );
    let malformed_run = run_cli(
        malformed.path(),
        &[
            "run",
            "req.ferro.json",
            "--workspace",
            path_arg(malformed.path()),
            "--json",
        ],
    );
    assert_eq!(malformed_run.code, 2);
    assert!(malformed_run.stderr.is_empty());
    let malformed_error = parse_json(&malformed_run.stdout);
    assert_eq!(malformed_error["ok"], false);
    assert_eq!(malformed_error["error"]["code"], "PARSE");

    let nonexistent = run_cli(
        root,
        &[
            "run",
            "req.ferro.json",
            "--workspace",
            path_arg(&root.join("does-not-exist")),
            "--json",
        ],
    );
    assert_eq!(nonexistent.code, 2);
    assert!(nonexistent.stderr.is_empty());
    let nonexistent_error = parse_json(&nonexistent.stdout);
    assert_eq!(nonexistent_error["schemaVersion"], 1);
    assert_eq!(nonexistent_error["ok"], false);
    assert!(
        nonexistent_error["error"]["code"]
            .as_str()
            .is_some_and(|code| !code.is_empty())
    );
}

#[test]
fn cli_workspace_discovery_environment_precedence_and_vars() {
    let server = TestServer::start(vec![
        ("/echo", ResponseSpec::text(200, "seen")),
        ("/ok", ResponseSpec::text(200, "ok")),
        ("/explicit", ResponseSpec::text(200, "explicit")),
    ]);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Discovery WS", Some("dev"));
    write_environment(
        root,
        "dev",
        &[
            ("baseUrl", server.url(), true),
            ("greeting", "from-dev", true),
        ],
        &[("token", "dev-secret", true)],
    );
    write_environment(
        root,
        "prod",
        &[
            ("baseUrl", server.url(), true),
            ("greeting", "from-prod", true),
        ],
        &[("token", "prod-secret", true)],
    );
    write_request(
        root,
        "api/nested/req.ferro.json",
        "GET",
        "{{baseUrl}}/echo?g={{greeting}}&t={{token}}&x={{extra}}",
        json!({}),
    );
    let nested = root.join("api/nested");
    let before = snapshot(root);

    let default_run = run_cli(
        &nested,
        &[
            "run",
            "req.ferro.json",
            "--var",
            "extra=one",
            "--var",
            "extra=two",
            "--json",
        ],
    );
    assert_eq!(default_run.code, 0, "stderr: {}", default_run.stderr);
    assert!(default_run.stderr.is_empty());
    assert!(!default_run.stdout.contains("dev-secret"));
    let default_report = parse_json(&default_run.stdout);
    assert_eq!(default_report["ok"], true);
    assert_eq!(default_report["workspace"], "Discovery WS");
    assert_eq!(default_report["environment"], "dev");
    let result = &default_report["results"][0];
    assert_eq!(result["path"], "api/nested/req.ferro.json");
    assert_eq!(result["ok"], true);
    assert_eq!(result["response"]["body"]["preview"], "seen");
    assert_eq!(result["response"]["redacted"], true);
    assert!(
        result["response"]["finalUrl"]
            .as_str()
            .is_some_and(|url| url.contains("[REDACTED]"))
    );
    assert!(
        result["request"]["url"]
            .as_str()
            .is_some_and(|url| url.contains("[REDACTED]") && url.contains("x=two"))
    );
    let first_request = server
        .requests()
        .last()
        .cloned()
        .expect("recorded default request");
    assert!(first_request.target.contains("g=from-dev"));
    assert!(first_request.target.contains("t=dev-secret"));
    assert!(first_request.target.contains("x=two"), "last --var wins");

    let explicit_run = run_cli(
        &nested,
        &[
            "run",
            "req.ferro.json",
            "--env",
            "prod",
            "--var",
            "greeting=from-var",
            "--var",
            "greeting=last-wins",
            "--var",
            "token=override-secret",
            "--var",
            "extra=three",
            "--json",
        ],
    );
    assert_eq!(explicit_run.code, 0, "stderr: {}", explicit_run.stderr);
    assert!(explicit_run.stderr.is_empty());
    assert!(!explicit_run.stdout.contains("override-secret"));
    assert!(!explicit_run.stdout.contains("prod-secret"));
    assert!(!explicit_run.stdout.contains("dev-secret"));
    let explicit_report = parse_json(&explicit_run.stdout);
    assert_eq!(explicit_report["ok"], true);
    assert_eq!(explicit_report["environment"], "prod");
    let explicit_result = &explicit_report["results"][0];
    assert_eq!(explicit_result["response"]["redacted"], true);
    assert!(
        explicit_result["response"]["finalUrl"]
            .as_str()
            .is_some_and(|url| url.contains("[REDACTED]"))
    );
    assert!(
        explicit_result["request"]["url"]
            .as_str()
            .is_some_and(|url| url.contains("g=last-wins") && url.contains("x=three"))
    );
    let second_request = server
        .requests()
        .last()
        .cloned()
        .expect("recorded explicit request");
    assert!(second_request.target.contains("g=last-wins"));
    assert!(second_request.target.contains("t=override-secret"));
    assert!(second_request.target.contains("x=three"));

    let explicit_workspace = tempfile::tempdir().expect("explicit workspace");
    write_workspace(explicit_workspace.path(), "Explicit WS", None);
    write_request(
        explicit_workspace.path(),
        "req.ferro.json",
        "GET",
        &format!("{}/explicit", server.url()),
        json!({}),
    );
    let explicit_ws_run = run_cli(
        &nested,
        &[
            "run",
            "req.ferro.json",
            "--workspace",
            path_arg(explicit_workspace.path()),
            "--json",
        ],
    );
    assert_eq!(
        explicit_ws_run.code, 0,
        "stderr: {}",
        explicit_ws_run.stderr
    );
    let explicit_ws_report = parse_json(&explicit_ws_run.stdout);
    assert_eq!(explicit_ws_report["workspace"], "Explicit WS");
    assert_eq!(explicit_ws_report["results"][0]["path"], "req.ferro.json");
    assert_eq!(
        explicit_ws_report["results"][0]["response"]["body"]["preview"],
        "explicit"
    );

    let plain = tempfile::tempdir().expect("plain folder");
    write_request(
        plain.path(),
        "plain.ferro.json",
        "GET",
        &format!("{}/ok", server.url()),
        json!({}),
    );
    let plain_before = snapshot(plain.path());
    let fallback_run = run_cli(plain.path(), &["run", "plain.ferro.json", "--json"]);
    assert_eq!(fallback_run.code, 0, "stderr: {}", fallback_run.stderr);
    let fallback_report = parse_json(&fallback_run.stdout);
    assert_eq!(fallback_report["ok"], true);
    assert_eq!(fallback_report["environment"], Value::Null);
    assert!(
        fallback_report["workspace"]
            .as_str()
            .is_some_and(|name| !name.is_empty())
    );
    assert_eq!(
        fallback_report["results"][0]["response"]["body"]["preview"],
        "ok"
    );
    assert!(!plain.path().join(".ferroapi").exists());
    assert_eq!(
        snapshot(plain.path()),
        plain_before,
        "cwd fallback must not write metadata"
    );
    assert_eq!(
        snapshot(root),
        before,
        "discovery runs must not modify the workspace"
    );
}

#[test]
fn cli_redacts_environment_secrets_and_literal_credentials() {
    let server = TestServer::start(vec![
        (
            "/echo",
            ResponseSpec::text(200, "s3cr3t-token bearer-literal")
                .header("Content-Type", "text/plain")
                .header("X-Echo", "s3cr3t-token")
                .header("X-Auth-Echo", "Bearer bearer-literal"),
        ),
        (
            "/echo2",
            ResponseSpec::text(200, "api-literal")
                .header("Content-Type", "text/plain")
                .header("X-Api-Echo", "api-literal"),
        ),
        (
            "/echo3",
            ResponseSpec::text(200, "header-literal")
                .header("Content-Type", "text/plain")
                .header("X-Header-Echo", "Bearer header-literal"),
        ),
    ]);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Secrets WS", None);
    write_environment(
        root,
        "dev",
        &[("baseUrl", server.url(), true)],
        &[("token", "s3cr3t-token", true)],
    );
    write_request(
        root,
        "a-secret.ferro.json",
        "GET",
        "{{baseUrl}}/echo?key={{token}}",
        json!({"auth": {"type": "bearer", "token": "bearer-literal"}}),
    );
    write_request(
        root,
        "b-api.ferro.json",
        "GET",
        "{{baseUrl}}/echo2",
        json!({
            "auth": {
                "type": "apiKey",
                "key": "api_key",
                "value": "api-literal",
                "in": "query"
            }
        }),
    );
    write_request(
        root,
        "c-header.ferro.json",
        "GET",
        "{{baseUrl}}/echo3",
        json!({
            "headers": [
                {"key": "Authorization", "value": "Bearer header-literal", "enabled": true}
            ]
        }),
    );

    let run = run_cli(
        root,
        &[
            "run",
            ".",
            "--workspace",
            path_arg(root),
            "--env",
            "dev",
            "--json",
        ],
    );
    assert_eq!(
        run.code, 0,
        "stderr: {}\nstdout: {}",
        run.stderr, run.stdout
    );
    assert!(run.stderr.is_empty());
    for secret in [
        "s3cr3t-token",
        "bearer-literal",
        "api-literal",
        "header-literal",
    ] {
        assert!(!run.stdout.contains(secret), "leaked secret: {secret}");
    }
    assert!(run.stdout.contains("[REDACTED]"));

    let report = parse_json(&run.stdout);
    assert_eq!(report["ok"], true);
    assert_eq!(
        report["summary"],
        json!({"total": 3, "succeeded": 3, "failed": 0})
    );
    let results = report["results"].as_array().expect("results array");
    assert_eq!(results[0]["path"], "a-secret.ferro.json");
    assert_eq!(results[1]["path"], "b-api.ferro.json");
    assert_eq!(results[2]["path"], "c-header.ferro.json");

    let secret_response = &results[0]["response"];
    assert_eq!(secret_response["redacted"], true);
    assert_eq!(secret_response["body"]["preview"], "[REDACTED] [REDACTED]");
    assert_eq!(find_header(secret_response, "x-echo"), Some("[REDACTED]"));
    assert_eq!(
        find_header(secret_response, "x-auth-echo"),
        Some("Bearer [REDACTED]")
    );
    assert!(
        secret_response["finalUrl"]
            .as_str()
            .is_some_and(|url| url.contains("[REDACTED]"))
    );
    assert!(
        results[0]["request"]["url"]
            .as_str()
            .is_some_and(|url| url.contains("[REDACTED]"))
    );

    let api_response = &results[1]["response"];
    assert_eq!(api_response["redacted"], true);
    assert_eq!(api_response["body"]["preview"], "[REDACTED]");
    assert_eq!(find_header(api_response, "x-api-echo"), Some("[REDACTED]"));
    assert!(
        api_response["finalUrl"]
            .as_str()
            .is_some_and(|url| url.contains("api_key=[REDACTED]"))
    );

    let header_response = &results[2]["response"];
    assert_eq!(header_response["redacted"], true);
    assert_eq!(header_response["body"]["preview"], "[REDACTED]");
    assert_eq!(
        find_header(header_response, "x-header-echo"),
        Some("[REDACTED]")
    );

    let requests = server.requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(
        requests[0].headers.get("authorization").map(String::as_str),
        Some("Bearer bearer-literal")
    );
    assert!(requests[1].target.contains("api_key=api-literal"));
    assert_eq!(
        requests[2].headers.get("authorization").map(String::as_str),
        Some("Bearer header-literal")
    );
}

#[test]
fn cli_strips_set_cookie_headers_and_redacts_binary_previews() {
    let mut binary = vec![0x00, 0xFF];
    binary.extend_from_slice(b"s3cr3t-token");
    binary.push(0x01);
    let server = TestServer::start(vec![
        (
            "/cookies",
            ResponseSpec::text(200, "clean body")
                .header("Content-Type", "text/plain")
                .header("Set-Cookie", "sid=FAKE_COOKIE; HttpOnly")
                .header("Set-Cookie2", "legacy=FAKE_COOKIE2")
                .header("X-Safe", "visible"),
        ),
        (
            "/binary",
            ResponseSpec::bytes(200, binary.clone())
                .header("Content-Type", "application/octet-stream"),
        ),
    ]);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Secrets WS", None);
    write_environment(
        root,
        "dev",
        &[("baseUrl", server.url(), true)],
        &[("token", "s3cr3t-token", true)],
    );
    write_request(
        root,
        "cookies.ferro.json",
        "GET",
        "{{baseUrl}}/cookies",
        json!({}),
    );
    write_request(
        root,
        "binary.ferro.json",
        "GET",
        "{{baseUrl}}/binary",
        json!({}),
    );

    let run = run_cli(
        root,
        &[
            "run",
            ".",
            "--workspace",
            path_arg(root),
            "--env",
            "dev",
            "--json",
        ],
    );
    assert_eq!(
        run.code, 0,
        "stderr: {}\nstdout: {}",
        run.stderr, run.stdout
    );
    assert!(run.stderr.is_empty());
    for secret in ["FAKE_COOKIE", "FAKE_COOKIE2", "s3cr3t-token"] {
        assert!(!run.stdout.contains(secret), "leaked secret: {secret}");
    }
    assert!(!run.stdout.to_ascii_lowercase().contains("set-cookie"));

    let report = parse_json(&run.stdout);
    assert_eq!(report["ok"], true);
    let results = report["results"].as_array().expect("results");
    assert_eq!(results[0]["path"], "binary.ferro.json");
    assert_eq!(results[1]["path"], "cookies.ferro.json");

    let binary_response = &results[0]["response"];
    assert_eq!(binary_response["redacted"], true);
    assert_eq!(binary_response["body"]["kind"], "binary");
    assert_eq!(binary_response["body"]["encoding"], "base64");
    assert_eq!(binary_response["body"]["totalBytes"], binary.len() as u64);
    let preview = binary_response["body"]["preview"]
        .as_str()
        .expect("base64 preview");
    let preview_bytes = STANDARD.decode(preview).expect("valid base64 preview");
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
    assert_eq!(preview_bytes.first(), Some(&0u8));
    assert_eq!(preview_bytes.last(), Some(&1u8));

    let cookie_response = &results[1]["response"];
    assert_eq!(cookie_response["redacted"], true);
    assert_eq!(find_header(cookie_response, "x-safe"), Some("visible"));
    assert_eq!(
        cookie_response["size"]["headersBytes"],
        reported_headers_bytes(cookie_response)
    );
    assert!(
        cookie_response["headers"]
            .as_array()
            .expect("headers")
            .iter()
            .all(|header| header["name"]
                .as_str()
                .is_none_or(|name| !name.eq_ignore_ascii_case("set-cookie")
                    && !name.eq_ignore_ascii_case("set-cookie2")))
    );
}

#[test]
fn cli_preview_is_bounded_to_256_kib() {
    let server = TestServer::start(vec![(
        "/big",
        ResponseSpec::bytes(200, vec![b'a'; 300 * 1024]).header("Content-Type", "text/plain"),
    )]);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Preview WS", None);
    write_request(
        root,
        "big.ferro.json",
        "GET",
        &format!("{}/big", server.url()),
        json!({}),
    );

    let run = run_cli(
        root,
        &[
            "run",
            "big.ferro.json",
            "--workspace",
            path_arg(root),
            "--json",
        ],
    );
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty());
    let report = parse_json(&run.stdout);
    assert_eq!(report["ok"], true);
    let body = &report["results"][0]["response"]["body"];
    assert_eq!(body["kind"], "text");
    assert_eq!(body["previewTruncated"], true);
    assert_eq!(body["totalBytes"], 300 * 1024);
    let preview = body["preview"].as_str().expect("preview string");
    assert_eq!(preview.len(), 256 * 1024);
    assert!(preview.bytes().all(|byte| byte == b'a'));
    assert_eq!(
        report["results"][0]["response"]["size"]["bodyBytes"],
        300 * 1024
    );
}

#[test]
fn cli_human_output_is_plain_and_exits_one_on_item_failure() {
    let server = TestServer::start(vec![("/fail", ResponseSpec::text(500, "boom"))]);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Human WS", None);
    write_request(
        root,
        "fail.ferro.json",
        "GET",
        &format!("{}/fail", server.url()),
        json!({}),
    );

    let run = run_cli(
        root,
        &["run", "fail.ferro.json", "--workspace", path_arg(root)],
    );
    assert_eq!(run.code, 1, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    assert!(!has_ansi(&run.stdout), "piped output must not contain ANSI");
    assert!(run.stdout.contains("Workspace: Human WS"));
    assert!(run.stdout.contains("FAIL fail"));
    assert!(
        run.stdout.contains("Response: 500 Internal Server Error"),
        "stdout: {:?}",
        run.stdout
    );
    assert!(run.stdout.contains("boom"));
    assert!(
        run.stdout
            .contains("Summary: 0 succeeded, 1 failed, 1 total")
    );
    assert!(run.stdout.contains("Failed"));
    assert!(run.stdout.ends_with('\n'));
}

#[test]
fn cli_connection_failure_is_an_item_error_with_exit_one() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind closed port");
    let address = listener.local_addr().expect("closed port address");
    drop(listener);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Connect WS", None);
    write_request(
        root,
        "connect.ferro.json",
        "GET",
        &format!("http://{address}/unreachable"),
        json!({}),
    );

    let run = run_cli(
        root,
        &[
            "run",
            "connect.ferro.json",
            "--workspace",
            path_arg(root),
            "--json",
        ],
    );
    assert_eq!(run.code, 1, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    let report = parse_json(&run.stdout);
    assert_eq!(report["ok"], false);
    assert_eq!(
        report["summary"],
        json!({"total": 1, "succeeded": 0, "failed": 1})
    );
    let result = &report["results"][0];
    assert_eq!(result["ok"], false);
    assert!(result.get("response").is_none());
    assert!(result.get("request").is_some());
    assert_eq!(result["error"]["code"], "CONNECT");
    assert_eq!(
        result["error"]["message"],
        "Could not connect to the server"
    );
}

#[test]
fn cli_url_userinfo_credentials_are_redacted() {
    let base64_credential = STANDARD.encode("url-user-secret:url-pass-secret");
    let expected_authorization = format!("Basic {base64_credential}");
    let server = TestServer::start(vec![(
        "/echo",
        ResponseSpec::text(200, "ok").header("X-Auth-Echo", &expected_authorization),
    )]);
    let host = server
        .url()
        .strip_prefix("http://")
        .expect("test server URL uses http");
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Userinfo WS", None);
    write_request(
        root,
        "userinfo.ferro.json",
        "GET",
        &format!("http://url-user-secret:url-pass-secret@{host}/echo"),
        json!({}),
    );

    let run = run_cli(
        root,
        &[
            "run",
            "userinfo.ferro.json",
            "--workspace",
            path_arg(root),
            "--json",
        ],
    );
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    assert!(
        !run.stdout.contains("url-user-secret"),
        "URL username leaked: {}",
        run.stdout
    );
    assert!(
        !run.stdout.contains("url-pass-secret"),
        "URL password leaked: {}",
        run.stdout
    );
    assert!(
        !run.stdout.contains(&base64_credential),
        "base64 URL credential leaked: {}",
        run.stdout
    );
    let report = parse_json(&run.stdout);
    let result = &report["results"][0];
    let response = &result["response"];
    assert_eq!(response["redacted"], true);
    assert_eq!(response["redirected"], false);
    assert_eq!(
        find_header(response, "x-auth-echo"),
        Some("Basic [REDACTED]")
    );
    assert!(
        result["request"]["url"]
            .as_str()
            .is_some_and(|url| url.contains("[REDACTED]"))
    );

    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(
        requests[0].headers.get("authorization").map(String::as_str),
        Some(expected_authorization.as_str())
    );
}
