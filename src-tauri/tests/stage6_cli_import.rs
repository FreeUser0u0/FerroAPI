//! Black-box tests for headless import, export, schema introspection and
//! import fidelity fixes.

mod support;

use std::fs;
use std::path::Path;

use ferro_api_lib::models::request::RequestFile;
use serde_json::{Value, json};
use support::*;

fn run_import_json(cwd: &Path, source: &Path, workspace: &Path, extra: &[&str]) -> CliRun {
    let mut args = vec![
        "import",
        path_arg(source),
        "--workspace",
        path_arg(workspace),
        "--json",
    ];
    args.extend_from_slice(extra);
    run_cli(cwd, &args)
}

fn run_export_json(cwd: &Path, workspace: &Path, destination: &Path) -> CliRun {
    run_cli(
        cwd,
        &[
            "export",
            "--workspace",
            path_arg(workspace),
            "--destination",
            path_arg(destination),
            "--json",
        ],
    )
}

fn parse_file_json(path: &Path) -> Value {
    let bytes = fs::read(path).unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
    serde_json::from_slice(&bytes)
        .unwrap_or_else(|error| panic!("parse {}: {error}", path.display()))
}

fn parse_request_file(path: &Path) -> RequestFile {
    serde_json::from_value(parse_file_json(path))
        .unwrap_or_else(|error| panic!("parse request {}: {error}", path.display()))
}

fn demo_collection() -> Value {
    json!({
        "info": {
            "name": "Demo API",
            "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
        },
        "variables": [
            { "key": "baseUrl", "value": "https://api.example.test" }
        ],
        "item": [
            {
                "name": "Users",
                "item": [{
                    "name": "Ping",
                    "request": {
                        "method": "GET",
                        "header": [{ "key": "X-Trace", "value": "yes" }],
                        "url": "{{baseUrl}}/ping"
                    }
                }]
            },
            {
                "name": "Create",
                "request": {
                    "method": "POST",
                    "header": [{ "key": "X-Trace", "value": "yes" }],
                    "url": "{{baseUrl}}/create",
                    "body": {
                        "mode": "raw",
                        "raw": "{\"name\":\"Ada\"}",
                        "options": { "raw": { "language": "json" } }
                    }
                }
            }
        ]
    })
}

#[test]
fn cli_help_and_schema_list_import_export_and_introspection() {
    let directory = tempfile::tempdir().expect("cwd");
    let root = directory.path();

    let root_help = run_cli(root, &["--help"]);
    assert_eq!(root_help.code, 0, "stderr: {}", root_help.stderr);
    assert!(root_help.stderr.is_empty());
    for command in ["run", "import", "export", "schema", "mcp"] {
        assert!(
            root_help.stdout.contains(command),
            "root help must list {command}: {}",
            root_help.stdout
        );
    }

    let import_help = run_cli(root, &["import", "--help"]);
    assert_eq!(import_help.code, 0, "stderr: {}", import_help.stderr);
    assert!(import_help.stderr.is_empty());
    for flag in [
        "--workspace",
        "--destination",
        "--policy",
        "--apply",
        "--include-environments",
        "--json",
    ] {
        assert!(
            import_help.stdout.contains(flag),
            "import help must list {flag}: {}",
            import_help.stdout
        );
    }

    let export_help = run_cli(root, &["export", "--help"]);
    assert_eq!(export_help.code, 0, "stderr: {}", export_help.stderr);
    assert!(export_help.stderr.is_empty());
    for flag in ["--workspace", "--destination", "--json"] {
        assert!(
            export_help.stdout.contains(flag),
            "export help must list {flag}: {}",
            export_help.stdout
        );
    }

    for args in [vec!["schema"], vec!["schema", "--json"]] {
        let schema = run_cli(root, &args);
        assert_eq!(schema.code, 0, "stderr: {}", schema.stderr);
        assert!(schema.stderr.is_empty());
        assert!(!has_ansi(&schema.stdout));
        assert!(schema.stdout.ends_with('\n'));
        let document = parse_json(&schema.stdout);
        assert_eq!(document["schemaVersion"], 1);
        assert_eq!(document["tool"], "ferro");
        assert!(document["version"].as_str().is_some());
        let commands = document["commands"].as_array().expect("commands array");
        let names: Vec<&str> = commands
            .iter()
            .filter_map(|command| command["name"].as_str())
            .collect();
        for expected in ["run", "import", "export", "schema", "mcp"] {
            assert!(
                names.contains(&expected),
                "schema must list {expected}: {names:?}"
            );
        }
        assert!(commands.iter().all(|command| command["usage"].is_string()));
        assert!(document["schemas"].is_array());
    }

    let schema_repeat = run_cli(root, &["schema", "--json"]);
    assert_eq!(
        schema_repeat.stdout,
        run_cli(root, &["schema", "--json"]).stdout,
        "schema output must be deterministic"
    );
}

#[test]
fn cli_import_preview_is_read_only_and_reports_plan() {
    let source_dir = tempfile::tempdir().expect("source");
    write_json(
        source_dir.path(),
        "demo.postman_collection.json",
        &demo_collection(),
    );
    let source = source_dir.path().join("demo.postman_collection.json");
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    let before = snapshot(root);

    let run = run_import_json(root, &source, root, &[]);
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    assert!(!has_ansi(&run.stdout));
    assert!(run.stdout.starts_with("{\n"));
    assert!(run.stdout.ends_with("}\n"));
    let report = parse_json(&run.stdout);
    assert_eq!(report["schemaVersion"], 1);
    assert_eq!(report["ok"], true);
    assert_eq!(report["applied"], false);
    assert_eq!(report["format"], "postman");
    assert_eq!(report["sourceName"], "Demo API");
    assert_eq!(report["requestCount"], 2);
    assert_eq!(report["folderCount"], 1);
    assert_eq!(report["folders"], json!(["Users"]));
    assert_eq!(report["environments"], json!(["Demo API"]));
    assert_eq!(report["warnings"], json!([]));
    assert!(report.get("result").is_none());
    assert!(report.get("destination").is_none());
    assert_eq!(snapshot(root), before, "preview must not write anything");
    assert!(!root.join(".ferroapi").exists());

    let human = run_cli(
        root,
        &["import", path_arg(&source), "--workspace", path_arg(root)],
    );
    assert_eq!(human.code, 0, "stderr: {}", human.stderr);
    assert!(human.stderr.is_empty());
    assert!(!has_ansi(&human.stdout));
    assert!(human.stdout.contains("Demo API"));
    assert!(human.stdout.contains("Preview only"));
    assert_eq!(snapshot(root), before);
}

#[test]
fn cli_import_apply_is_idempotent_and_preserves_sentinels() {
    let source_dir = tempfile::tempdir().expect("source");
    write_json(
        source_dir.path(),
        "demo.postman_collection.json",
        &demo_collection(),
    );
    let source = source_dir.path().join("demo.postman_collection.json");
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Target", None);
    write_text(root, "notes/sentinel.txt", "do not touch\n");
    write_request(
        root,
        "keep.ferro.json",
        "GET",
        "https://keep.example.test",
        json!({}),
    );
    let initial = snapshot(root);

    let first = run_import_json(root, &source, root, &["--apply", "--include-environments"]);
    assert_eq!(first.code, 0, "stderr: {}", first.stderr);
    assert!(first.stderr.is_empty(), "stderr: {}", first.stderr);
    let report = parse_json(&first.stdout);
    assert_eq!(report["applied"], true);
    assert_eq!(report["ok"], true);
    assert_eq!(report["policy"], "skip");
    assert_eq!(report["includeEnvironments"], true);
    // Two requests plus one environment are created.
    assert_eq!(report["result"]["created"], 3);
    assert_eq!(report["result"]["overwritten"], 0);
    assert_eq!(report["result"]["skipped"], 0);
    assert_eq!(report["result"]["environments"], json!(["Demo API"]));
    assert_eq!(report["result"]["errors"], json!([]));
    assert_eq!(report["result"]["firstRequest"], "Users/Ping.ferro.json");
    assert!(root.join("Users/Ping.ferro.json").is_file());
    assert!(root.join("Create.ferro.json").is_file());
    assert!(root.join(".ferroapi/environments/Demo API.json").is_file());
    assert!(
        !root
            .join(".ferroapi/environments/Demo API.secrets.json")
            .exists()
    );

    let after_first = snapshot(root);
    for sentinel in [
        "notes/sentinel.txt",
        "keep.ferro.json",
        ".ferroapi/workspace.json",
    ] {
        assert_eq!(
            after_first.get(sentinel),
            initial.get(sentinel),
            "sentinel {sentinel} changed"
        );
    }
    assert_eq!(first.stdout.matches("\"schemaVersion\"").count(), 1);

    let second = run_import_json(root, &source, root, &["--apply", "--include-environments"]);
    assert_eq!(second.code, 0, "stderr: {}", second.stderr);
    assert!(second.stderr.is_empty());
    let second_report = parse_json(&second.stdout);
    assert_eq!(second_report["result"]["created"], 0);
    assert_eq!(second_report["result"]["overwritten"], 0);
    assert_eq!(second_report["result"]["skipped"], 3);
    assert_eq!(
        snapshot(root),
        after_first,
        "skip re-import must not change bytes"
    );

    let overwrite = run_import_json(
        root,
        &source,
        root,
        &["--apply", "--include-environments", "--policy", "overwrite"],
    );
    assert_eq!(overwrite.code, 0, "stderr: {}", overwrite.stderr);
    let overwrite_report = parse_json(&overwrite.stdout);
    assert_eq!(overwrite_report["result"]["created"], 0);
    assert_eq!(overwrite_report["result"]["overwritten"], 3);
    assert_eq!(overwrite_report["result"]["skipped"], 0);
    assert_eq!(snapshot(root), after_first);

    let rename = run_import_json(
        root,
        &source,
        root,
        &["--apply", "--include-environments", "--policy", "rename"],
    );
    assert_eq!(rename.code, 0, "stderr: {}", rename.stderr);
    let rename_report = parse_json(&rename.stdout);
    assert_eq!(rename_report["result"]["created"], 3);
    assert!(root.join("Users/Ping (2).ferro.json").is_file());
    assert!(root.join("Create (2).ferro.json").is_file());
    assert!(
        root.join(".ferroapi/environments/Demo API (2).json")
            .is_file()
    );
    assert_eq!(
        fs::read(root.join("Users/Ping.ferro.json")).expect("original"),
        after_first["Users/Ping.ferro.json"]
    );

    let human = run_cli(
        root,
        &[
            "import",
            path_arg(&source),
            "--workspace",
            path_arg(root),
            "--apply",
        ],
    );
    assert_eq!(human.code, 0, "stderr: {}", human.stderr);
    assert!(human.stderr.is_empty());
    assert!(!has_ansi(&human.stdout));
    assert!(human.stdout.contains("Created:"));
    assert!(human.stdout.contains("Skipped:"));
}

#[test]
fn cli_import_rejects_malformed_sources_and_traversal_without_writes() {
    let source_dir = tempfile::tempdir().expect("source");
    write_text(source_dir.path(), "broken.json", "{ not json");
    let broken = source_dir.path().join("broken.json");
    write_text(source_dir.path(), "broken.yaml", "openapi: [broken\n");
    let broken_yaml = source_dir.path().join("broken.yaml");
    write_json(
        source_dir.path(),
        "demo.postman_collection.json",
        &demo_collection(),
    );
    let valid = source_dir.path().join("demo.postman_collection.json");

    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Errors", None);
    write_text(root, "sentinel.txt", "keep\n");
    let before = snapshot(root);

    for bad in [&broken, &broken_yaml] {
        let run = run_import_json(root, bad, root, &["--apply"]);
        assert_eq!(run.code, 2, "stdout: {} stderr: {}", run.stdout, run.stderr);
        assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
        assert!(!has_ansi(&run.stdout));
        let error = parse_json(&run.stdout);
        assert_eq!(error["schemaVersion"], 1);
        assert_eq!(error["ok"], false);
        assert_eq!(error["error"]["code"], "PARSE");
        assert!(
            error["error"]["message"]
                .as_str()
                .is_some_and(|message| !message.is_empty())
        );
        assert_eq!(snapshot(root), before);
    }

    let missing = source_dir.path().join("missing.json");
    let missing_run = run_import_json(root, &missing, root, &["--apply"]);
    assert_eq!(missing_run.code, 2);
    let missing_error = parse_json(&missing_run.stdout);
    assert_eq!(missing_error["error"]["code"], "NOT_FOUND");
    assert_eq!(snapshot(root), before);

    let human = run_cli(
        root,
        &[
            "import",
            path_arg(&broken),
            "--workspace",
            path_arg(root),
            "--apply",
        ],
    );
    assert_eq!(human.code, 2);
    assert!(human.stdout.is_empty());
    assert!(human.stderr.contains("error [PARSE]"));
    assert_eq!(snapshot(root), before);

    let workspace_name = root
        .file_name()
        .expect("workspace folder name")
        .to_string_lossy()
        .into_owned();
    let escape_name = format!("stage6-escape-{workspace_name}");
    let escape_path = root.parent().expect("parent").join(&escape_name);
    assert!(!escape_path.exists());
    let traversal_arg = format!("../{escape_name}");
    let traversal = run_import_json(
        root,
        &valid,
        root,
        &["--apply", "--destination", &traversal_arg],
    );
    assert_eq!(traversal.code, 2, "stdout: {}", traversal.stdout);
    let traversal_error = parse_json(&traversal.stdout);
    assert_eq!(traversal_error["error"]["code"], "PATH_NOT_ALLOWED");
    assert!(!escape_path.exists());
    assert_eq!(snapshot(root), before);

    let outside = tempfile::tempdir().expect("outside");
    let absolute_destination = path_arg(outside.path());
    let absolute = run_import_json(
        root,
        &valid,
        root,
        &["--apply", "--destination", absolute_destination],
    );
    assert_eq!(absolute.code, 2);
    assert_eq!(
        parse_json(&absolute.stdout)["error"]["code"],
        "PATH_NOT_ALLOWED"
    );
    assert!(snapshot(outside.path()).is_empty());
    assert_eq!(snapshot(root), before);
}

#[test]
fn cli_import_preserves_base_path_and_content_type_headers() {
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Fidelity", None);

    let sources = tempfile::tempdir().expect("sources");

    let openapi = json!({
        "openapi": "3.0.0",
        "info": { "title": "Fidelity API" },
        "servers": [{ "url": "https://api.example.test/v1" }],
        "paths": {
            "/users/{id}": {
                "get": {
                    "tags": ["Users"],
                    "summary": "Get user",
                    "parameters": [
                        { "name": "id", "in": "path", "required": true, "example": "42" },
                        { "name": "X-Trace", "in": "header", "required": true, "example": "abc" },
                        { "name": "Content-Type", "in": "header", "required": true, "example": "application/json" }
                    ],
                    "responses": { "200": { "description": "ok" } }
                }
            }
        }
    });
    write_json(sources.path(), "openapi.json", &openapi);
    let openapi_run = run_import_json(
        root,
        &sources.path().join("openapi.json"),
        root,
        &["--apply", "--include-environments"],
    );
    assert_eq!(openapi_run.code, 0, "stderr: {}", openapi_run.stderr);
    let openapi_request = parse_file_json(&root.join("Users/Get user.ferro.json"));
    assert_eq!(openapi_request["url"], "{{baseUrl}}/v1/users/{{id}}");
    let openapi_headers = openapi_request["headers"].as_array().expect("headers");
    assert!(openapi_headers.iter().any(|header| {
        header["key"] == "X-Trace" && header["value"] == "abc" && header["enabled"] == true
    }));
    assert!(openapi_headers.iter().any(|header| {
        header["key"] == "Content-Type"
            && header["value"] == "application/json"
            && header["enabled"] == true
    }));
    let openapi_environment =
        parse_file_json(&root.join(".ferroapi/environments/Fidelity API.json"));
    let openapi_values = openapi_environment["values"].as_array().expect("values");
    assert!(
        openapi_values
            .iter()
            .any(|value| value["key"] == "baseUrl" && value["value"] == "https://api.example.test")
    );

    let postman = json!({
        "info": {
            "name": "Postman Fidelity",
            "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
        },
        "item": [{
            "name": "Post",
            "request": {
                "method": "POST",
                "header": [
                    { "key": "Content-Type", "value": "application/json" },
                    { "key": "X-Test", "value": "yes" }
                ],
                "url": "https://api.example.test/items",
                "body": {
                    "mode": "raw",
                    "raw": "{\"ok\":true}",
                    "options": { "raw": { "language": "json" } }
                }
            }
        }]
    });
    write_json(sources.path(), "postman.json", &postman);
    let postman_run = run_import_json(
        root,
        &sources.path().join("postman.json"),
        root,
        &["--apply"],
    );
    assert_eq!(postman_run.code, 0, "stderr: {}", postman_run.stderr);
    let postman_request = parse_file_json(&root.join("Post.ferro.json"));
    let postman_headers = postman_request["headers"].as_array().expect("headers");
    assert!(
        postman_headers
            .iter()
            .any(|header| header["key"] == "Content-Type" && header["value"] == "application/json")
    );
    assert!(
        postman_headers
            .iter()
            .any(|header| header["key"] == "X-Test" && header["value"] == "yes")
    );

    let insomnia = json!({
        "_type": "export",
        "__export_format": 4,
        "resources": [
            { "_id": "wrk_1", "_type": "workspace", "name": "Insomnia Fidelity" },
            {
                "_id": "req_1",
                "_type": "request",
                "parentId": "wrk_1",
                "name": "Insomnia Ping",
                "method": "POST",
                "url": "https://api.example.test/insomnia",
                "headers": [
                    { "name": "Content-Type", "value": "application/json" },
                    { "name": "X-Trace", "value": "insomnia" }
                ],
                "body": { "mimeType": "application/json", "text": "{}" }
            }
        ]
    });
    write_json(sources.path(), "insomnia.json", &insomnia);
    let insomnia_run = run_import_json(
        root,
        &sources.path().join("insomnia.json"),
        root,
        &["--apply"],
    );
    assert_eq!(insomnia_run.code, 0, "stderr: {}", insomnia_run.stderr);
    let insomnia_request = parse_file_json(&root.join("Insomnia Ping.ferro.json"));
    let insomnia_headers = insomnia_request["headers"].as_array().expect("headers");
    assert!(
        insomnia_headers
            .iter()
            .any(|header| header["key"] == "Content-Type" && header["value"] == "application/json")
    );

    write_text(
        sources.path(),
        "bruno.bru",
        "meta {\n  name: Bruno Ping\n  type: http\n  seq: 1\n}\n\npost {\n  url: https://api.example.test/bruno\n  body: json\n}\n\nheaders {\n  Content-Type: application/json\n  X-Bruno: yes\n}\n\nbody:json {\n  {\"ok\": true}\n}\n",
    );
    let bruno_run = run_import_json(root, &sources.path().join("bruno.bru"), root, &["--apply"]);
    assert_eq!(bruno_run.code, 0, "stderr: {}", bruno_run.stderr);
    let bruno_request = parse_file_json(&root.join("Bruno Ping.ferro.json"));
    let bruno_headers = bruno_request["headers"].as_array().expect("headers");
    assert!(
        bruno_headers
            .iter()
            .any(|header| header["key"] == "Content-Type" && header["value"] == "application/json")
    );
    assert!(
        bruno_headers
            .iter()
            .any(|header| header["key"] == "X-Bruno" && header["value"] == "yes")
    );
}

#[test]
fn cli_import_swagger_2_maps_body_auth_and_keeps_base_path() {
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Swagger", None);
    let sources = tempfile::tempdir().expect("sources");
    let swagger = json!({
        "swagger": "2.0",
        "info": { "title": "Swagger API" },
        "host": "petstore.example.test",
        "basePath": "/v2",
        "schemes": ["http"],
        "securityDefinitions": {
            "oauth": {
                "type": "oauth2",
                "flow": "implicit",
                "authorizationUrl": "https://example.test/auth",
                "scopes": {}
            }
        },
        "paths": {
            "/pet": {
                "post": {
                    "tags": ["pet"],
                    "summary": "Add pet",
                    "parameters": [{
                        "name": "body",
                        "in": "body",
                        "required": true,
                        "schema": {
                            "type": "object",
                            "properties": { "name": { "type": "string" } }
                        }
                    }],
                    "security": [{ "oauth": [] }]
                }
            }
        }
    });
    write_json(sources.path(), "swagger.json", &swagger);
    let run = run_import_json(
        root,
        &sources.path().join("swagger.json"),
        root,
        &["--apply", "--include-environments"],
    );
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    let request = parse_file_json(&root.join("pet/Add pet.ferro.json"));
    assert_eq!(request["url"], "{{baseUrl}}/pet");
    assert_eq!(request["body"]["type"], "json");
    assert_eq!(request["auth"]["type"], "bearer");
    let environment = parse_file_json(&root.join(".ferroapi/environments/Swagger API.json"));
    let values = environment["values"].as_array().expect("values");
    assert!(
        values.iter().any(|value| value["key"] == "baseUrl"
            && value["value"] == "http://petstore.example.test/v2")
    );
}

#[test]
fn cli_export_writes_deterministic_plain_text_and_round_trips() {
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Source WS", Some("dev"));
    write_text(root, "notes/sentinel.txt", "sentinel\n");
    write_environment(
        root,
        "dev",
        &[
            ("baseUrl", "https://api.example.test", true),
            ("off", "disabled", false),
        ],
        &[("token", "super-secret-value", true)],
    );
    write_request(
        root,
        "Users/List.ferro.json",
        "GET",
        "{{baseUrl}}/users",
        json!({
            "params": [{ "key": "page", "value": "1", "enabled": true }],
            "headers": [{ "key": "Accept", "value": "application/json", "enabled": true }],
            "auth": { "type": "bearer", "token": "{{token}}" },
            "description": "List users"
        }),
    );
    write_request(
        root,
        "Create.ferro.json",
        "POST",
        "{{baseUrl}}/users",
        json!({
            "body": { "type": "json", "raw": "{\"name\":\"Ada\"}" }
        }),
    );
    let workspace_before = snapshot(root);

    let export_parent = tempfile::tempdir().expect("export parent");
    let destination_one = export_parent.path().join("export-one");
    let export = run_export_json(root, root, &destination_one);
    assert_eq!(export.code, 0, "stderr: {}", export.stderr);
    assert!(export.stderr.is_empty(), "stderr: {}", export.stderr);
    assert!(!has_ansi(&export.stdout));
    let report = parse_json(&export.stdout);
    assert_eq!(report["schemaVersion"], 1);
    assert_eq!(report["ok"], true);
    assert_eq!(report["workspace"], "Source WS");
    assert_eq!(report["requestCount"], 2);
    assert_eq!(report["folderCount"], 1);
    assert_eq!(report["environments"], json!(["dev"]));
    assert_eq!(report["secretsIncluded"], false);
    assert!(report["files"].is_array());
    assert_eq!(
        snapshot(root),
        workspace_before,
        "export must not modify the workspace"
    );

    let exported = snapshot(&destination_one);
    assert!(exported.contains_key("Users/List.ferro.json"));
    assert!(exported.contains_key("Create.ferro.json"));
    assert!(exported.contains_key(".ferroapi/environments/dev.json"));
    assert!(!exported.keys().any(|path| path.contains("secrets")));
    for (path, bytes) in &exported {
        let text = String::from_utf8(bytes.clone()).expect("utf-8 export");
        assert!(text.ends_with('\n'), "{path} must end with newline");
        assert!(!text.contains('\r'), "{path} must use LF");
        assert!(
            !text.contains('\t'),
            "{path} must be canonical 2-space JSON"
        );
        assert!(
            !text.contains("super-secret-value"),
            "secret leaked in {path}"
        );
    }
    let env_text =
        String::from_utf8(exported[".ferroapi/environments/dev.json"].clone()).expect("env text");
    assert!(env_text.contains("baseUrl"));
    assert!(!env_text.contains("\"token\""));
    let source_list = parse_request_file(&root.join("Users/List.ferro.json"));
    let exported_list = parse_request_file(&destination_one.join("Users/List.ferro.json"));
    assert_eq!(exported_list, source_list);

    let destination_two = export_parent.path().join("export-two");
    let second_export = run_export_json(root, root, &destination_two);
    assert_eq!(second_export.code, 0, "stderr: {}", second_export.stderr);
    assert_eq!(
        snapshot(&destination_two),
        exported,
        "export must be deterministic"
    );

    let human = run_cli(
        root,
        &[
            "export",
            "--workspace",
            path_arg(root),
            "--destination",
            path_arg(&export_parent.path().join("export-human")),
        ],
    );
    assert_eq!(human.code, 0, "stderr: {}", human.stderr);
    assert!(human.stderr.is_empty());
    assert!(!has_ansi(&human.stdout));
    assert!(human.stdout.contains("Destination:"));
    assert!(human.stdout.contains("Secrets:"));

    let target = tempfile::tempdir().expect("target");
    write_workspace(target.path(), "Target", None);
    write_text(target.path(), "target-sentinel.txt", "keep\n");
    let target_sentinel = snapshot(target.path());

    let import = run_import_json(
        target.path(),
        &destination_one,
        target.path(),
        &["--apply", "--include-environments"],
    );
    assert_eq!(import.code, 0, "stderr: {}", import.stderr);
    assert!(import.stderr.is_empty(), "stderr: {}", import.stderr);
    let import_report = parse_json(&import.stdout);
    assert_eq!(import_report["format"], "ferro");
    assert_eq!(import_report["requestCount"], 2);
    assert_eq!(import_report["folderCount"], 1);
    assert_eq!(import_report["environments"], json!(["dev"]));
    assert_eq!(import_report["result"]["created"], 3);
    assert_eq!(import_report["result"]["errors"], json!([]));

    assert_eq!(
        parse_request_file(&target.path().join("Users/List.ferro.json")),
        source_list
    );
    assert_eq!(
        parse_request_file(&target.path().join("Create.ferro.json")),
        parse_request_file(&root.join("Create.ferro.json"))
    );
    let target_env = parse_file_json(&target.path().join(".ferroapi/environments/dev.json"));
    let source_env = parse_file_json(&root.join(".ferroapi/environments/dev.json"));
    assert_eq!(target_env, source_env);
    assert!(
        !target
            .path()
            .join(".ferroapi/environments/dev.secrets.json")
            .exists()
    );
    assert_eq!(
        fs::read(target.path().join("target-sentinel.txt")).expect("sentinel"),
        target_sentinel["target-sentinel.txt"]
    );
    assert_eq!(
        fs::read(target.path().join(".ferroapi/workspace.json")).expect("marker"),
        target_sentinel[".ferroapi/workspace.json"]
    );

    let after_import = snapshot(target.path());
    let reimport = run_import_json(
        target.path(),
        &destination_one,
        target.path(),
        &["--apply", "--include-environments"],
    );
    assert_eq!(reimport.code, 0, "stderr: {}", reimport.stderr);
    let reimport_report = parse_json(&reimport.stdout);
    assert_eq!(reimport_report["result"]["created"], 0);
    assert_eq!(reimport_report["result"]["skipped"], 3);
    assert_eq!(
        snapshot(target.path()),
        after_import,
        "re-import must not add duplicates or change bytes"
    );
}

#[test]
fn cli_export_rejects_traversal_and_workspace_overwrite() {
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Export Safety", None);
    write_request(
        root,
        "Ping.ferro.json",
        "GET",
        "https://api.example.test/ping",
        json!({}),
    );
    let before = snapshot(root);

    let workspace_name = root
        .file_name()
        .expect("workspace folder name")
        .to_string_lossy()
        .into_owned();
    let escape_name = format!("stage6-export-escape-{workspace_name}");
    let escape = root.parent().expect("parent").join(&escape_name);
    assert!(!escape.exists());
    let traversal_arg = format!("../{escape_name}");
    let traversal = run_cli(
        root,
        &[
            "export",
            "--workspace",
            path_arg(root),
            "--destination",
            &traversal_arg,
            "--json",
        ],
    );
    assert_eq!(traversal.code, 2, "stdout: {}", traversal.stdout);
    assert!(traversal.stderr.is_empty());
    let error = parse_json(&traversal.stdout);
    assert_eq!(error["schemaVersion"], 1);
    assert_eq!(error["ok"], false);
    assert_eq!(error["error"]["code"], "PATH_NOT_ALLOWED");
    assert!(
        !escape.exists(),
        "traversal must not create files outside the destination"
    );
    assert_eq!(snapshot(root), before);

    let same = run_export_json(root, root, root);
    assert_eq!(same.code, 2);
    assert_eq!(
        parse_json(&same.stdout)["error"]["code"],
        "PATH_NOT_ALLOWED"
    );
    assert_eq!(snapshot(root), before);

    let metadata_destination = root.join(".ferroapi").join("exported");
    let metadata = run_export_json(root, root, &metadata_destination);
    assert_eq!(metadata.code, 2);
    assert_eq!(
        parse_json(&metadata.stdout)["error"]["code"],
        "PATH_NOT_ALLOWED"
    );
    assert_eq!(snapshot(root), before);

    let human = run_cli(
        root,
        &[
            "export",
            "--workspace",
            path_arg(root),
            "--destination",
            &traversal_arg,
        ],
    );
    assert_eq!(human.code, 2);
    assert!(human.stdout.is_empty());
    assert!(human.stderr.contains("error [PATH_NOT_ALLOWED]"));
    assert!(!escape.exists());
    assert_eq!(snapshot(root), before);
}

#[test]
fn cli_import_rejects_invalid_environment_file_without_overwriting() {
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Env Safety", None);
    write_text(root, ".ferroapi/environments/Demo API.json", "{ not json");
    let broken_before = fs::read(root.join(".ferroapi/environments/Demo API.json")).expect("read");

    let source_dir = tempfile::tempdir().expect("source");
    write_json(
        source_dir.path(),
        "demo.postman_collection.json",
        &demo_collection(),
    );
    let run = run_import_json(
        root,
        &source_dir.path().join("demo.postman_collection.json"),
        root,
        &["--apply", "--include-environments"],
    );
    assert_eq!(run.code, 1, "stdout: {} stderr: {}", run.stdout, run.stderr);
    assert!(run.stderr.is_empty());
    let report = parse_json(&run.stdout);
    assert_eq!(report["ok"], false);
    assert_eq!(report["result"]["created"], 2);
    assert_eq!(report["result"]["environments"], json!([]));
    let errors = report["result"]["errors"].as_array().expect("errors");
    assert_eq!(errors.len(), 1);
    assert_eq!(
        fs::read(root.join(".ferroapi/environments/Demo API.json")).expect("read"),
        broken_before,
        "invalid environment file must not be overwritten"
    );
    assert!(
        !root
            .join(".ferroapi/environments/Demo API.secrets.json")
            .exists()
    );
}
