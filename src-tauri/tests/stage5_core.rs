//! Black-box end-to-end tests for native GraphQL requests and the Insomnia,
//! Bruno and Postman GraphQL import flows.
//!
//! Every test uses temporary workspace and fixture directories plus only the
//! public `ferro_api_lib` API, the `ferro` binary and loopback HTTP.

mod support;

use std::collections::BTreeMap;
use std::fs;

use ferro_api_lib::error::ErrorCode;
use ferro_api_lib::import::apply::apply;
use ferro_api_lib::import::{MAX_IMPORT_BYTES, parse_document, parse_file};
use ferro_api_lib::models::environment::EnvironmentValue;
use ferro_api_lib::models::import::{ImportApplyInput, ImportConflictPolicy, ImportFormat};
use ferro_api_lib::models::request::{
    AuthConfig, HttpMethod, MultipartFieldKind, RequestBody, RequestFile,
};
use ferro_api_lib::storage::Workspace;
use serde_json::{Value, json};
use support::*;

fn response_for(messages: &[Value], id: i64) -> &Value {
    messages
        .iter()
        .find(|message| message["id"] == json!(id))
        .unwrap_or_else(|| panic!("missing response for id {id}"))
}

fn tool_result(message: &Value) -> &Value {
    assert!(
        message.get("error").is_none(),
        "expected a tool result, got: {message}"
    );
    let result = &message["result"];
    let text = result["content"][0]["text"]
        .as_str()
        .unwrap_or_else(|| panic!("missing content text: {message}"));
    let parsed: Value = serde_json::from_str(text).expect("tool text must be JSON");
    assert_eq!(
        parsed, result["structuredContent"],
        "content text must equal structuredContent"
    );
    result
}

fn assert_modern_result(result: &Value) {
    assert_eq!(result["resultType"], "complete");
    assert_eq!(
        result["_meta"]["io.modelcontextprotocol/serverInfo"]["name"],
        "ferro"
    );
}

fn header_value<'a>(request: &'a RecordedRequest, name: &str) -> Option<&'a str> {
    request.headers.get(name).map(String::as_str)
}

fn values_by_key(values: &[EnvironmentValue]) -> BTreeMap<String, String> {
    values
        .iter()
        .map(|value| (value.key.clone(), value.value.clone()))
        .collect()
}

fn apply_input(include_environments: bool) -> ImportApplyInput {
    ImportApplyInput {
        import_id: "stage5-import".to_owned(),
        destination: String::new(),
        policy: ImportConflictPolicy::Skip,
        include_environments,
    }
}

#[test]
fn cli_runs_graphql_request_with_resolved_templates_and_compact_payload() {
    let server = TestServer::start(vec![(
        "/graphql",
        ResponseSpec::text(200, r#"{"data":{"ping":"pong"}}"#)
            .header("Content-Type", "application/json"),
    )]);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "GraphQL CLI", Some("dev"));
    write_environment(
        root,
        "dev",
        &[
            ("baseUrl", server.url(), true),
            ("operation", "Viewer", true),
            ("field", "viewer", true),
            ("trace", "trace-template", true),
        ],
        &[("token", "cli-secret-token", true)],
    );
    write_request(
        root,
        "graphql.ferro.json",
        "POST",
        "{{baseUrl}}/graphql",
        json!({
            "auth": {"type": "bearer", "token": "{{token}}"},
            "headers": [{"key": "X-Trace", "value": "{{trace}}", "enabled": true}],
            "body": {
                "type": "graphql",
                "query": "query {{operation}}($token: String!) { {{field}}(token: $token) { id } }",
                "variables": "{\"token\":\"{{token}}\"}",
                "operationName": "{{operation}}"
            }
        }),
    );
    let before = snapshot(root);

    let run = run_cli(
        root,
        &[
            "run",
            "graphql.ferro.json",
            "--workspace",
            path_arg(root),
            "--json",
        ],
    );
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    assert!(!has_ansi(&run.stdout));
    assert!(
        !run.stdout.contains("cli-secret-token"),
        "CLI report leaked an environment secret"
    );
    assert_eq!(snapshot(root), before, "run must not modify the workspace");

    let report = parse_json(&run.stdout);
    assert_eq!(report["schemaVersion"], 1);
    assert_eq!(report["ok"], true);
    assert_eq!(report["environment"], "dev");
    assert_eq!(
        report["summary"],
        json!({"total": 1, "succeeded": 1, "failed": 0})
    );
    let result = &report["results"][0];
    assert_eq!(result["path"], "graphql.ferro.json");
    assert_eq!(result["name"], "graphql");
    assert_eq!(result["ok"], true);
    assert_eq!(result["request"]["method"], "POST");
    assert_eq!(
        result["request"]["url"],
        format!("{}/graphql", server.url())
    );
    assert!(result.get("error").is_none());
    assert_eq!(result["response"]["status"], 200);

    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    let sent = &requests[0];
    assert_eq!(sent.method, "POST");
    assert_eq!(sent.target, "/graphql");
    assert_eq!(sent.path, "/graphql");
    assert_eq!(header_value(sent, "content-type"), Some("application/json"));
    assert_eq!(
        header_value(sent, "authorization"),
        Some("Bearer cli-secret-token")
    );
    assert_eq!(header_value(sent, "x-trace"), Some("trace-template"));
    assert_eq!(
        String::from_utf8(sent.body.clone()).expect("body text"),
        r#"{"query":"query Viewer($token: String!) { viewer(token: $token) { id } }","operationName":"Viewer","variables":{"token":"cli-secret-token"}}"#
    );
}

#[test]
fn cli_rejects_invalid_graphql_bodies_before_sending_and_never_echoes_values() {
    let server = TestServer::start(vec![(
        "/graphql",
        ResponseSpec::text(200, r#"{"data":{"ping":"pong"}}"#)
            .header("Content-Type", "application/json"),
    )]);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "GraphQL Validation", None);
    let secret = "super-secret-variable-value";
    let cases = [
        (
            "invalid-json.ferro.json",
            json!({
                "body": {
                    "type": "graphql",
                    "query": "query { viewer { id } }",
                    "variables": "{\"token\":\"super-secret-variable-value\",\"oops\": }",
                    "operationName": "SecretOperation"
                }
            }),
            "GraphQL variables must be a valid JSON object",
        ),
        (
            "non-object.ferro.json",
            json!({
                "body": {
                    "type": "graphql",
                    "query": "query { viewer { id } }",
                    "variables": "[\"super-secret-variable-value\"]"
                }
            }),
            "GraphQL variables must be a JSON object",
        ),
        (
            "empty-query.ferro.json",
            json!({
                "body": {
                    "type": "graphql",
                    "query": "   \n\t",
                    "variables": "{\"token\":\"super-secret-variable-value\"}"
                }
            }),
            "Enter a GraphQL query before sending the request",
        ),
    ];
    for (path, extra, _) in &cases {
        write_request(
            root,
            path,
            "POST",
            &format!("{}/graphql", server.url()),
            extra.clone(),
        );
    }
    let before = snapshot(root);

    for (path, _, expected_message) in &cases {
        let run = run_cli(
            root,
            &["run", path, "--workspace", path_arg(root), "--json"],
        );
        assert_eq!(run.code, 1, "path: {path}, stderr: {}", run.stderr);
        assert!(
            run.stderr.is_empty(),
            "path: {path}, stderr: {}",
            run.stderr
        );
        assert!(!has_ansi(&run.stdout), "path: {path}");
        assert!(
            !run.stdout.contains(secret),
            "path: {path} leaked the variable value in stdout"
        );
        assert!(
            !run.stderr.contains(secret),
            "path: {path} leaked the variable value in stderr"
        );
        assert!(
            !run.stdout.contains("SecretOperation"),
            "path: {path} leaked the operation name"
        );
        let report = parse_json(&run.stdout);
        assert_eq!(report["schemaVersion"], 1, "path: {path}");
        assert_eq!(report["ok"], false, "path: {path}");
        assert_eq!(
            report["summary"],
            json!({"total": 1, "succeeded": 0, "failed": 1}),
            "path: {path}"
        );
        let result = &report["results"][0];
        assert_eq!(result["ok"], false, "path: {path}");
        assert!(result.get("response").is_none(), "path: {path}");
        assert_eq!(result["error"]["code"], "INVALID_INPUT", "path: {path}");
        assert_eq!(
            result["error"]["message"], *expected_message,
            "path: {path}"
        );
        assert!(
            result["error"].get("detail").is_none(),
            "path: {path}, error: {}",
            result["error"]
        );
    }
    assert_eq!(
        server.request_count(),
        0,
        "invalid GraphQL bodies must fail before the network"
    );
    assert_eq!(
        snapshot(root),
        before,
        "failed runs must not modify the workspace"
    );
}

#[test]
fn graphql_request_files_keep_wire_defaults_and_omit_empty_operation_name() {
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Wire WS", None);
    write_request(
        root,
        "minimal.ferro.json",
        "POST",
        "https://example.test/graphql",
        json!({"body": {"type": "graphql", "query": "query { viewer { id } }"}}),
    );
    write_request(
        root,
        "empty-op.ferro.json",
        "POST",
        "https://example.test/graphql",
        json!({
            "body": {
                "type": "graphql",
                "query": "query { ping }",
                "operationName": ""
            }
        }),
    );
    let (workspace, _) = Workspace::open(root, |_| {}).expect("open workspace");

    let minimal = workspace
        .files()
        .load("minimal.ferro.json")
        .expect("load minimal");
    assert_eq!(
        minimal.request.body,
        RequestBody::Graphql {
            query: "query { viewer { id } }".to_owned(),
            variables: String::new(),
            operation_name: String::new(),
        }
    );
    let serialized = serde_json::to_value(&minimal.request).expect("serialize");
    assert_eq!(
        serialized["body"],
        json!({
            "type": "graphql",
            "query": "query { viewer { id } }",
            "variables": ""
        })
    );

    let empty_op = workspace
        .files()
        .load("empty-op.ferro.json")
        .expect("load empty op");
    assert_eq!(
        empty_op.request.body,
        RequestBody::Graphql {
            query: "query { ping }".to_owned(),
            variables: String::new(),
            operation_name: String::new(),
        }
    );
    let serialized = serde_json::to_value(&empty_op.request).expect("serialize");
    assert_eq!(
        serialized["body"],
        json!({"type": "graphql", "query": "query { ping }", "variables": ""})
    );
    assert!(serialized["body"].get("operationName").is_none());

    let with_operation = RequestFile {
        method: HttpMethod::Post,
        url: "https://example.test/graphql".to_owned(),
        body: RequestBody::Graphql {
            query: "query Viewer { viewer { id } }".to_owned(),
            variables: r#"{"id":1}"#.to_owned(),
            operation_name: "Viewer".to_owned(),
        },
        ..RequestFile::default()
    };
    let saved = workspace
        .files()
        .create_request("", "full", &with_operation)
        .expect("create request");
    let disk: Value = serde_json::from_str(
        &fs::read_to_string(root.join(&saved.path)).expect("read written request"),
    )
    .expect("request JSON");
    assert_eq!(disk["body"]["type"], "graphql");
    assert_eq!(disk["body"]["query"], "query Viewer { viewer { id } }");
    assert_eq!(disk["body"]["variables"], r#"{"id":1}"#);
    assert_eq!(disk["body"]["operationName"], "Viewer");
    let reloaded = workspace.files().load(&saved.path).expect("reload request");
    assert_eq!(reloaded.request.body, with_operation.body);
}

#[test]
fn mcp_graphql_request_get_returns_metadata_only_and_request_run_sends_payload() {
    let server = TestServer::start(vec![(
        "/graphql",
        ResponseSpec::text(200, r#"{"data":{"ping":"pong"}}"#)
            .header("Content-Type", "application/json"),
    )]);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "GraphQL MCP", Some("dev"));
    write_environment(
        root,
        "dev",
        &[
            ("baseUrl", server.url(), true),
            ("trace", "trace-value", true),
        ],
        &[("token", "mcp-secret-token", true)],
    );
    let query = "query SecretOperation($token: String!) { secretViewer(token: $token) { id } }";
    let variables = r#"{"token":"variable-secret-value"}"#;
    write_request(
        root,
        "graphql.ferro.json",
        "POST",
        "{{baseUrl}}/graphql",
        json!({
            "auth": {"type": "bearer", "token": "{{token}}"},
            "headers": [{"key": "X-Trace", "value": "{{trace}}", "enabled": true}],
            "body": {
                "type": "graphql",
                "query": query,
                "variables": variables,
                "operationName": "SecretOperation"
            }
        }),
    );
    let before = snapshot(root);

    let legacy_lines = vec![
        initialize(1, "2025-11-25"),
        legacy_call(2, "request_get", json!({"path": "graphql.ferro.json"})),
        legacy_call(
            3,
            "request_get",
            json!({"path": "graphql.ferro.json", "extra": true}),
        ),
    ];
    let legacy = run_mcp(root, Some(root), false, &lines_input(&legacy_lines));
    assert_eq!(legacy.code, 0, "stderr: {}", legacy.stderr);
    assert!(legacy.stderr.is_empty(), "stderr: {}", legacy.stderr);
    assert!(!has_ansi(&legacy.stdout));
    assert_eq!(snapshot(root), before, "request_get must not modify files");
    let messages = parse_messages(&legacy.stdout);
    assert_eq!(messages.len(), 3);

    let get_result = tool_result(response_for(&messages, 2));
    assert_eq!(get_result["isError"], false);
    let view = &get_result["structuredContent"];
    assert_eq!(view["schemaVersion"], 1);
    assert_eq!(view["path"], "graphql.ferro.json");
    assert_eq!(view["name"], "graphql");
    assert_eq!(view["method"], "POST");
    assert_eq!(view["transport"], "http");
    assert_eq!(view["url"], "{{baseUrl}}/graphql");
    assert_eq!(
        view["body"],
        json!({
            "type": "graphql",
            "byteLength": query.len(),
            "variablesByteLength": variables.len(),
            "hasOperationName": true
        })
    );
    assert_eq!(view["auth"], json!({"type": "bearer"}));
    assert_eq!(
        view["headers"],
        json!([{"key": "X-Trace", "enabled": true}])
    );
    for forbidden in [
        "SecretOperation",
        "secretViewer",
        "variable-secret-value",
        "mcp-secret-token",
        "{{token}}",
        "trace-value",
    ] {
        assert!(
            !legacy.stdout.contains(forbidden),
            "request_get leaked {forbidden:?}: {}",
            legacy.stdout
        );
    }
    let extra = response_for(&messages, 3);
    assert!(extra.get("result").is_none());
    assert_eq!(extra["error"]["code"], -32602);
    assert!(
        extra["error"]["message"]
            .as_str()
            .is_some_and(|text| text.contains("Unexpected argument"))
    );
    assert_eq!(server.request_count(), 0);

    let modern_lines = vec![
        modern_call(
            1,
            "request_run",
            json!({"path": "graphql.ferro.json", "environment": "dev"}),
        ),
        modern_call(
            2,
            "request_run",
            json!({"path": "graphql.ferro.json", "environment": "dev", "extra": true}),
        ),
    ];
    let modern = run_mcp(root, Some(root), false, &lines_input(&modern_lines));
    assert_eq!(modern.code, 0, "stderr: {}", modern.stderr);
    assert!(modern.stderr.is_empty(), "stderr: {}", modern.stderr);
    assert!(!has_ansi(&modern.stdout));
    assert_eq!(snapshot(root), before, "request_run must not modify files");
    let messages = parse_messages(&modern.stdout);
    assert_eq!(messages.len(), 2);

    let run_result = tool_result(response_for(&messages, 1));
    assert_modern_result(run_result);
    assert_eq!(run_result["isError"], false);
    let report = &run_result["structuredContent"];
    assert_eq!(report["schemaVersion"], 1);
    assert_eq!(report["ok"], true);
    assert_eq!(report["environment"], "dev");
    assert_eq!(
        report["summary"],
        json!({"total": 1, "succeeded": 1, "failed": 0})
    );
    assert_eq!(report["results"][0]["ok"], true);
    assert_eq!(report["results"][0]["response"]["status"], 200);
    let extra = response_for(&messages, 2);
    assert!(extra.get("result").is_none());
    assert_eq!(extra["error"]["code"], -32602);
    assert!(
        extra["error"]["message"]
            .as_str()
            .is_some_and(|text| text.contains("Unexpected argument"))
    );

    let requests = server.requests();
    assert_eq!(
        requests.len(),
        1,
        "the invalid extra-field call must not send a request"
    );
    let sent = &requests[0];
    assert_eq!(sent.method, "POST");
    assert_eq!(sent.target, "/graphql");
    assert_eq!(header_value(sent, "content-type"), Some("application/json"));
    assert_eq!(
        header_value(sent, "authorization"),
        Some("Bearer mcp-secret-token")
    );
    assert_eq!(header_value(sent, "x-trace"), Some("trace-value"));
    assert_eq!(
        String::from_utf8(sent.body.clone()).expect("body text"),
        r#"{"query":"query SecretOperation($token: String!) { secretViewer(token: $token) { id } }","operationName":"SecretOperation","variables":{"token":"variable-secret-value"}}"#
    );
    for forbidden in [
        "SecretOperation",
        "secretViewer",
        "variable-secret-value",
        "mcp-secret-token",
        "{{token}}",
        "trace-value",
    ] {
        assert!(
            !modern.stdout.contains(forbidden),
            "request_run leaked {forbidden:?}: {}",
            modern.stdout
        );
    }
}

#[test]
fn mcp_graphql_read_only_mode_keeps_metadata_inspection_and_blocks_runs() {
    let server = TestServer::start(vec![(
        "/graphql",
        ResponseSpec::text(200, r#"{"data":{"ping":"pong"}}"#)
            .header("Content-Type", "application/json"),
    )]);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "GraphQL Read Only", Some("dev"));
    write_environment(
        root,
        "dev",
        &[("baseUrl", server.url(), true)],
        &[("token", "readonly-secret-token", true)],
    );
    let query = "query ReadOnlyQuery { readonlyViewer { id } }";
    let variables = r#"{"token":"readonly-variable-secret"}"#;
    write_request(
        root,
        "graphql.ferro.json",
        "POST",
        "{{baseUrl}}/graphql",
        json!({
            "body": {
                "type": "graphql",
                "query": query,
                "variables": variables,
                "operationName": "ReadOnlyOperation"
            }
        }),
    );
    let before = snapshot(root);

    let lines = vec![
        initialize(1, "2025-11-25"),
        rpc(2, "tools/list", None),
        legacy_call(3, "request_get", json!({"path": "graphql.ferro.json"})),
        legacy_call(4, "request_run", json!({"path": "graphql.ferro.json"})),
        modern_call(5, "request_run", json!({"path": "graphql.ferro.json"})),
    ];
    let run = run_mcp(root, Some(root), true, &lines_input(&lines));
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    assert!(!has_ansi(&run.stdout));
    assert_eq!(snapshot(root), before);
    let messages = parse_messages(&run.stdout);
    assert_eq!(messages.len(), 5);

    let tools = response_for(&messages, 2)["result"]["tools"]
        .as_array()
        .expect("tools");
    let names: Vec<&str> = tools
        .iter()
        .map(|tool| tool["name"].as_str().expect("tool name"))
        .collect();
    assert_eq!(
        names,
        vec!["workspace_tree", "request_get", "environments_list"]
    );
    let request_get_tool = tools
        .iter()
        .find(|tool| tool["name"] == "request_get")
        .expect("request_get tool");
    assert_eq!(
        request_get_tool["inputSchema"]["additionalProperties"],
        false
    );

    let legacy_run = response_for(&messages, 4);
    assert!(legacy_run.get("result").is_none());
    assert_eq!(legacy_run["error"]["code"], -32602);
    assert!(
        legacy_run["error"]["message"]
            .as_str()
            .is_some_and(|text| text.contains("Unknown tool: request_run"))
    );
    let modern_run = response_for(&messages, 5);
    assert!(modern_run.get("result").is_none());
    assert_eq!(modern_run["error"]["code"], -32602);

    let get_result = tool_result(response_for(&messages, 3));
    assert_eq!(get_result["isError"], false);
    assert_eq!(
        get_result["structuredContent"]["body"],
        json!({
            "type": "graphql",
            "byteLength": query.len(),
            "variablesByteLength": variables.len(),
            "hasOperationName": true
        })
    );
    for forbidden in [
        "ReadOnlyQuery",
        "readonlyViewer",
        "ReadOnlyOperation",
        "readonly-variable-secret",
        "readonly-secret-token",
    ] {
        assert!(
            !run.stdout.contains(forbidden),
            "read-only session leaked {forbidden:?}: {}",
            run.stdout
        );
    }
    assert_eq!(
        server.request_count(),
        0,
        "read-only sessions must not send network requests"
    );
}

#[test]
fn insomnia_json_and_yaml_exports_map_graphql_and_apply_to_a_runnable_workspace() {
    let server = TestServer::start(vec![(
        "/graphql",
        ResponseSpec::text(200, r#"{"data":{"ping":"pong"}}"#)
            .header("Content-Type", "application/json"),
    )]);
    let query = "query Users($token: String!) { users(token: $token) { id } }";
    let export = json!({
        "_type": "export",
        "__export_format": 4,
        "resources": [
            {"_id": "wrk_1", "_type": "workspace", "name": "Demo"},
            {"_id": "fld_1", "_type": "request_group", "parentId": "wrk_1", "name": "Users"},
            {"_id": "fld_2", "_type": "request_group", "parentId": "fld_1", "name": "Admin"},
            {
                "_id": "req_1",
                "_type": "request",
                "parentId": "fld_2",
                "name": "List users",
                "method": "POST",
                "url": "{{ _.baseUrl }}/graphql",
                "headers": [
                    {"name": "X-Trace", "value": "{{ _.trace }}"},
                    {"name": "Content-Type", "value": "application/json"}
                ],
                "authentication": {"type": "bearer", "token": "{{ _.token }}"},
                "body": {
                    "mimeType": "application/graphql",
                    "text": serde_json::to_string(&json!({
                        "query": query,
                        "variables": {"token": "{{ _.token }}"},
                        "operationName": "Users"
                    })).expect("GraphQL text")
                }
            },
            {
                "_id": "env_1",
                "_type": "environment",
                "parentId": "wrk_1",
                "name": "Staging",
                "data": {
                    "baseUrl": server.url(),
                    "trace": "trace-value",
                    "token": "insomnia-secret-token",
                    "port": 8080
                }
            }
        ]
    });
    let fixture = tempfile::tempdir().expect("Insomnia fixture");
    write_json(fixture.path(), "insomnia.json", &export);

    let plan = parse_file(&fixture.path().join("insomnia.json")).expect("parse Insomnia JSON");
    assert_eq!(plan.format, ImportFormat::Insomnia);
    assert_eq!(plan.source_name, "Demo");
    assert_eq!(
        plan.folders,
        vec!["Users".to_owned(), "Users/Admin".to_owned()]
    );
    assert_eq!(plan.requests.len(), 1);
    let planned = &plan.requests[0];
    assert_eq!(planned.folder, "Users/Admin");
    assert_eq!(planned.name, "List users");
    assert_eq!(planned.request.method, HttpMethod::Post);
    assert_eq!(planned.request.url, "{{baseUrl}}/graphql");
    assert_eq!(planned.request.headers.len(), 2);
    assert_eq!(planned.request.headers[0].key, "X-Trace");
    assert_eq!(planned.request.headers[0].value, "{{trace}}");
    assert!(planned.request.headers[0].enabled);
    assert_eq!(planned.request.headers[1].key, "Content-Type");
    assert_eq!(planned.request.headers[1].value, "application/json");
    assert!(planned.request.headers[1].enabled);
    assert_eq!(
        planned.request.auth,
        AuthConfig::Bearer {
            token: "{{token}}".to_owned()
        }
    );
    assert_eq!(
        planned.request.body,
        RequestBody::Graphql {
            query: query.to_owned(),
            variables: r#"{"token":"{{token}}"}"#.to_owned(),
            operation_name: "Users".to_owned(),
        }
    );
    assert!(plan.warnings.is_empty(), "warnings: {:?}", plan.warnings);
    assert_eq!(plan.environments.len(), 1);
    let environment = &plan.environments[0];
    assert_eq!(environment.name, "Staging");
    let mut expected_values = BTreeMap::new();
    expected_values.insert("baseUrl".to_owned(), server.url().to_owned());
    expected_values.insert("trace".to_owned(), "trace-value".to_owned());
    expected_values.insert("token".to_owned(), "insomnia-secret-token".to_owned());
    expected_values.insert("port".to_owned(), "8080".to_owned());
    assert_eq!(values_by_key(&environment.values), expected_values);
    assert!(environment.secrets.is_empty());

    let yaml = r#"_type: export
__export_format: 4
resources:
  - _id: wrk_yaml
    _type: workspace
    name: YAML Demo
  - _id: fld_reports
    _type: request_group
    parentId: wrk_yaml
    name: Reports
  - _id: req_daily
    _type: request
    parentId: fld_reports
    name: Daily
    method: POST
    url: "{{ _.baseUrl }}/graphql"
    headers:
      - name: X-Trace
        value: "{{ _.trace }}"
      - name: Content-Type
        value: application/json
    authentication:
      type: bearer
      token: "{{ _.token }}"
      prefix: Token
    body:
      mimeType: application/graphql
      text: '{"query":"query Daily($day: String!) { daily(day: $day) { id } }","variables":{"day":"{{ _.day }}"},"operationName":"Daily"}'
  - _id: env_yaml
    _type: environment
    parentId: wrk_yaml
    name: YAML Env
    data:
      baseUrl: https://yaml.example.test
      token: yaml-token
      trace: yaml-trace
      day: monday
"#;
    let yaml_plan = parse_document(yaml, None).expect("parse Insomnia YAML");
    assert_eq!(yaml_plan.format, ImportFormat::Insomnia);
    assert_eq!(yaml_plan.source_name, "YAML Demo");
    assert_eq!(yaml_plan.folders, vec!["Reports".to_owned()]);
    assert_eq!(yaml_plan.requests.len(), 1);
    let yaml_request = &yaml_plan.requests[0];
    assert_eq!(yaml_request.folder, "Reports");
    assert_eq!(yaml_request.name, "Daily");
    assert_eq!(yaml_request.request.method, HttpMethod::Post);
    assert_eq!(yaml_request.request.url, "{{baseUrl}}/graphql");
    assert_eq!(yaml_request.request.headers.len(), 2);
    assert_eq!(yaml_request.request.headers[0].key, "X-Trace");
    assert_eq!(yaml_request.request.headers[0].value, "{{trace}}");
    assert_eq!(yaml_request.request.headers[1].key, "Content-Type");
    assert_eq!(yaml_request.request.headers[1].value, "application/json");
    assert!(yaml_request.request.headers[1].enabled);
    assert_eq!(
        yaml_request.request.auth,
        AuthConfig::Bearer {
            token: "{{token}}".to_owned()
        }
    );
    assert_eq!(
        yaml_request.request.body,
        RequestBody::Graphql {
            query: "query Daily($day: String!) { daily(day: $day) { id } }".to_owned(),
            variables: r#"{"day":"{{day}}"}"#.to_owned(),
            operation_name: "Daily".to_owned(),
        }
    );
    assert!(
        yaml_plan.warnings.iter().any(|warning| {
            warning.path == "Reports/Daily"
                && warning.message == "The custom bearer prefix was ignored"
        }),
        "warnings: {:?}",
        yaml_plan.warnings
    );
    assert_eq!(yaml_plan.environments.len(), 1);
    let yaml_environment = &yaml_plan.environments[0];
    assert_eq!(yaml_environment.name, "YAML Env");
    let yaml_values = values_by_key(&yaml_environment.values);
    assert_eq!(
        yaml_values.get("baseUrl").map(String::as_str),
        Some("https://yaml.example.test")
    );
    assert_eq!(yaml_values.get("day").map(String::as_str), Some("monday"));

    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Insomnia WS", None);
    let (workspace, _) = Workspace::open(root, |_| {}).expect("open workspace");
    let applied = apply(&workspace, &plan, &apply_input(true)).expect("apply import");
    assert_eq!(applied.created, 2, "one request and one environment");
    assert_eq!(applied.overwritten, 0);
    assert_eq!(applied.skipped, 0);
    assert_eq!(applied.environments, vec!["Staging".to_owned()]);
    assert!(applied.errors.is_empty(), "errors: {:?}", applied.errors);
    let first = applied.first_request.expect("first request path");
    assert_eq!(first, "Users/Admin/List users.ferro.json");

    let written: Value = serde_json::from_str(
        &fs::read_to_string(root.join(&first)).expect("read imported request"),
    )
    .expect("imported request JSON");
    assert_eq!(written["method"], "POST");
    assert_eq!(written["url"], "{{baseUrl}}/graphql");
    assert_eq!(
        written["headers"],
        json!([
            {"key": "X-Trace", "value": "{{trace}}", "enabled": true},
            {"key": "Content-Type", "value": "application/json", "enabled": true}
        ])
    );
    assert_eq!(
        written["auth"],
        json!({"type": "bearer", "token": "{{token}}"})
    );
    assert_eq!(
        written["body"],
        json!({
            "type": "graphql",
            "query": query,
            "variables": r#"{"token":"{{token}}"}"#,
            "operationName": "Users"
        })
    );
    let environment_path = root.join(".ferroapi/environments/Staging.json");
    let environment_json: Value = serde_json::from_str(
        &fs::read_to_string(&environment_path).expect("read imported environment"),
    )
    .expect("environment JSON");
    assert_eq!(environment_json["version"], 1);
    assert_eq!(environment_json["values"].as_array().map(Vec::len), Some(4));
    assert!(
        !root
            .join(".ferroapi/environments/Staging.secrets.json")
            .exists()
    );
    let store = workspace.environment_store().expect("environment store");
    let loaded_environment = store.load("Staging").expect("load imported environment");
    assert_eq!(values_by_key(&loaded_environment.values), expected_values);
    assert!(loaded_environment.secrets.is_empty());

    let loaded = workspace
        .files()
        .load(&first)
        .expect("load imported request");
    assert_eq!(
        loaded.request.body,
        RequestBody::Graphql {
            query: query.to_owned(),
            variables: r#"{"token":"{{token}}"}"#.to_owned(),
            operation_name: "Users".to_owned(),
        }
    );
    let before_run = snapshot(root);
    let run = run_cli(
        root,
        &[
            "run",
            first.as_str(),
            "--workspace",
            path_arg(root),
            "--env",
            "Staging",
            "--json",
        ],
    );
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    assert!(!has_ansi(&run.stdout));
    assert!(!run.stdout.contains("insomnia-secret-token"));
    assert_eq!(snapshot(root), before_run);
    let report = parse_json(&run.stdout);
    assert_eq!(report["ok"], true);
    assert_eq!(report["environment"], "Staging");
    assert_eq!(
        report["summary"],
        json!({"total": 1, "succeeded": 1, "failed": 0})
    );
    assert_eq!(report["results"][0]["response"]["status"], 200);

    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    let sent = &requests[0];
    assert_eq!(sent.method, "POST");
    assert_eq!(sent.target, "/graphql");
    assert_eq!(header_value(sent, "content-type"), Some("application/json"));
    assert_eq!(
        header_value(sent, "authorization"),
        Some("Bearer insomnia-secret-token")
    );
    assert_eq!(header_value(sent, "x-trace"), Some("trace-value"));
    assert_eq!(
        String::from_utf8(sent.body.clone()).expect("body text"),
        r#"{"query":"query Users($token: String!) { users(token: $token) { id } }","operationName":"Users","variables":{"token":"insomnia-secret-token"}}"#
    );
}

#[test]
fn bruno_collection_import_inherits_context_and_applies_runnable_requests() {
    let server = TestServer::start(vec![
        (
            "/users",
            ResponseSpec::text(200, r#"{"ok":true}"#).header("Content-Type", "application/json"),
        ),
        (
            "/graphql",
            ResponseSpec::text(200, r#"{"data":{"ping":"pong"}}"#)
                .header("Content-Type", "application/json"),
        ),
    ]);
    let collection = tempfile::tempdir().expect("Bruno collection");
    let source = collection.path();
    write_text(
        source,
        "bruno.json",
        r#"{"name":"Demo API","ignore":["ignored.bru"]}"#,
    );
    write_text(
        source,
        "collection.bru",
        r#"headers {
  X-Collection: yes
}

auth {
  mode: bearer
}

auth:bearer {
  token: {{token}}
}
"#,
    );
    write_text(
        source,
        "users/folder.bru",
        r#"meta {
  name: Users
}

headers {
  X-Folder: yes
  Accept: text/plain
}
"#,
    );
    write_text(
        source,
        "users/list.bru",
        r#"meta {
  name: List
}

get {
  url: {{baseUrl}}/users
  auth: inherit
}

headers {
  Accept: application/json
}
"#,
    );
    write_text(
        source,
        "users/upload.bru",
        r#"meta {
  name: Upload
}

post {
  url: {{baseUrl}}/upload
}

body:multipart-form {
  file: @file(data/logo.png) @contentType(image/png)
  note: hello
}
"#,
    );
    write_text(
        source,
        "graphql.bru",
        r#"meta {
  name: Graph
  type: graphql
}

post {
  url: {{baseUrl}}/graphql
}

body:graphql {
  query {
    ping
  }
}

body:graphql:vars {
  {"id": 1}
}
"#,
    );
    write_text(
        source,
        "ignored.bru",
        "meta {\n  name: Ignored\n}\n\nget {\n  url: {{baseUrl}}/ignored\n}\n",
    );
    write_text(
        source,
        "environments/base.bru",
        r#"vars {
  region: eu
  token: bruno-secret-token
  note: base
}

vars:secret [
  apiKey
]
"#,
    );
    let child_environment = format!(
        "extends: base\n\nvars {{\n  baseUrl: {}\n  note: child\n}}\n",
        server.url()
    );
    write_text(source, "environments/child.bru", &child_environment);

    let plan = parse_file(source).expect("parse Bruno collection");
    assert_eq!(plan.format, ImportFormat::Bruno);
    assert_eq!(plan.source_name, "Demo API");
    assert_eq!(plan.folders, vec!["Users".to_owned()]);
    assert_eq!(plan.requests.len(), 3);
    assert_eq!(plan.warnings.len(), 1, "warnings: {:?}", plan.warnings);
    assert_eq!(plan.warnings[0].path, "Users/Upload");
    assert_eq!(
        plan.warnings[0].message,
        "A file part was imported without a workspace file. Attach it before sending."
    );

    let list = plan
        .requests
        .iter()
        .find(|request| request.name == "List")
        .expect("List request");
    assert_eq!(list.folder, "Users");
    assert_eq!(list.request.method, HttpMethod::Get);
    assert_eq!(list.request.url, "{{baseUrl}}/users");
    let list_headers: Vec<(&str, &str)> = list
        .request
        .headers
        .iter()
        .map(|header| (header.key.as_str(), header.value.as_str()))
        .collect();
    assert_eq!(
        list_headers,
        vec![
            ("X-Collection", "yes"),
            ("X-Folder", "yes"),
            ("Accept", "application/json"),
        ]
    );
    assert_eq!(
        list.request.auth,
        AuthConfig::Bearer {
            token: "{{token}}".to_owned()
        }
    );
    assert_eq!(list.request.body, RequestBody::None);

    let upload = plan
        .requests
        .iter()
        .find(|request| request.name == "Upload")
        .expect("Upload request");
    assert_eq!(upload.folder, "Users");
    assert_eq!(upload.request.method, HttpMethod::Post);
    let RequestBody::Multipart { fields } = &upload.request.body else {
        panic!("expected multipart body");
    };
    assert_eq!(fields.len(), 2);
    let file = fields
        .iter()
        .find(|field| field.key == "file")
        .expect("file field");
    assert_eq!(file.kind, MultipartFieldKind::File);
    assert!(!file.enabled);
    assert_eq!(file.value, "");
    assert_eq!(file.file_path.as_deref(), Some("data/logo.png"));
    let note = fields
        .iter()
        .find(|field| field.key == "note")
        .expect("note field");
    assert_eq!(note.kind, MultipartFieldKind::Text);
    assert!(note.enabled);
    assert_eq!(note.value, "hello");

    let graph = plan
        .requests
        .iter()
        .find(|request| request.name == "Graph")
        .expect("Graph request");
    assert_eq!(graph.folder, "");
    assert_eq!(graph.request.method, HttpMethod::Post);
    assert_eq!(graph.request.url, "{{baseUrl}}/graphql");
    assert_eq!(graph.request.headers.len(), 1);
    assert_eq!(graph.request.headers[0].key, "X-Collection");
    assert_eq!(graph.request.headers[0].value, "yes");
    assert_eq!(
        graph.request.auth,
        AuthConfig::Bearer {
            token: "{{token}}".to_owned()
        }
    );
    assert_eq!(
        graph.request.body,
        RequestBody::Graphql {
            query: "query {\n  ping\n}".to_owned(),
            variables: r#"{"id": 1}"#.to_owned(),
            operation_name: String::new(),
        }
    );
    assert!(
        !plan
            .requests
            .iter()
            .any(|request| request.name == "Ignored")
    );

    assert_eq!(
        plan.environments
            .iter()
            .map(|environment| environment.name.as_str())
            .collect::<Vec<_>>(),
        vec!["base", "child"]
    );
    let base = plan
        .environments
        .iter()
        .find(|environment| environment.name == "base")
        .expect("base environment");
    assert_eq!(
        values_by_key(&base.values),
        BTreeMap::from([
            ("region".to_owned(), "eu".to_owned()),
            ("token".to_owned(), "bruno-secret-token".to_owned()),
            ("note".to_owned(), "base".to_owned()),
        ])
    );
    assert_eq!(base.secrets.len(), 1);
    assert_eq!(base.secrets[0].key, "apiKey");
    assert_eq!(base.secrets[0].value, "");
    assert!(base.secrets[0].enabled);

    let child = plan
        .environments
        .iter()
        .find(|environment| environment.name == "child")
        .expect("child environment");
    let expected_child = BTreeMap::from([
        ("region".to_owned(), "eu".to_owned()),
        ("token".to_owned(), "bruno-secret-token".to_owned()),
        ("note".to_owned(), "child".to_owned()),
        ("baseUrl".to_owned(), server.url().to_owned()),
    ]);
    assert_eq!(values_by_key(&child.values), expected_child);
    assert_eq!(child.secrets.len(), 1);
    assert_eq!(child.secrets[0].key, "apiKey");
    assert_eq!(child.secrets[0].value, "");
    assert!(child.secrets[0].enabled);

    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Bruno WS", None);
    let (workspace, _) = Workspace::open(root, |_| {}).expect("open workspace");
    let applied = apply(&workspace, &plan, &apply_input(true)).expect("apply import");
    assert_eq!(applied.created, 5, "three requests and two environments");
    assert_eq!(applied.overwritten, 0);
    assert_eq!(applied.skipped, 0);
    assert_eq!(
        applied.environments,
        vec!["base".to_owned(), "child".to_owned()]
    );
    assert!(applied.errors.is_empty(), "errors: {:?}", applied.errors);
    assert_eq!(applied.first_request.as_deref(), Some("Graph.ferro.json"));

    let graph_text = fs::read_to_string(root.join("Graph.ferro.json")).expect("read Graph request");
    assert!(graph_text.ends_with("}\n"));
    let graph_json: Value = serde_json::from_str(&graph_text).expect("Graph JSON");
    assert_eq!(graph_json["method"], "POST");
    assert_eq!(graph_json["url"], "{{baseUrl}}/graphql");
    assert_eq!(
        graph_json["auth"],
        json!({"type": "bearer", "token": "{{token}}"})
    );
    assert_eq!(
        graph_json["headers"],
        json!([{"key": "X-Collection", "value": "yes", "enabled": true}])
    );
    assert_eq!(
        graph_json["body"],
        json!({
            "type": "graphql",
            "query": "query {\n  ping\n}",
            "variables": r#"{"id": 1}"#
        })
    );
    assert!(graph_json["body"].get("operationName").is_none());
    assert!(!root.join("Ignored.ferro.json").exists());

    let list_json: Value = serde_json::from_str(
        &fs::read_to_string(root.join("Users/List.ferro.json")).expect("read List request"),
    )
    .expect("List JSON");
    assert_eq!(list_json["method"], "GET");
    assert_eq!(list_json["url"], "{{baseUrl}}/users");
    assert_eq!(
        list_json["headers"],
        json!([
            {"key": "X-Collection", "value": "yes", "enabled": true},
            {"key": "X-Folder", "value": "yes", "enabled": true},
            {"key": "Accept", "value": "application/json", "enabled": true}
        ])
    );
    assert_eq!(
        list_json["auth"],
        json!({"type": "bearer", "token": "{{token}}"})
    );

    let upload_json: Value = serde_json::from_str(
        &fs::read_to_string(root.join("Users/Upload.ferro.json")).expect("read Upload request"),
    )
    .expect("Upload JSON");
    assert_eq!(upload_json["body"]["type"], "multipart");
    assert_eq!(
        upload_json["body"]["fields"],
        json!([
            {
                "key": "file",
                "value": "",
                "enabled": false,
                "kind": "file",
                "filePath": "data/logo.png"
            },
            {"key": "note", "value": "hello", "enabled": true, "kind": "text"}
        ])
    );

    let child_public = root.join(".ferroapi/environments/child.json");
    let child_secrets = root.join(".ferroapi/environments/child.secrets.json");
    assert!(child_public.is_file());
    assert!(child_secrets.is_file());
    let child_json: Value =
        serde_json::from_str(&fs::read_to_string(&child_public).expect("read child env"))
            .expect("child env JSON");
    let child_values = child_json["values"].as_array().expect("child values");
    assert_eq!(child_values.len(), 4);
    assert!(
        child_values
            .iter()
            .any(|value| value["key"] == "baseUrl" && value["value"] == server.url())
    );
    assert!(
        child_values
            .iter()
            .any(|value| value["key"] == "note" && value["value"] == "child")
    );
    let child_secret_json: Value =
        serde_json::from_str(&fs::read_to_string(&child_secrets).expect("read child secrets"))
            .expect("child secrets JSON");
    assert_eq!(
        child_secret_json["values"],
        json!([{"key": "apiKey", "value": "", "enabled": true}])
    );
    let store = workspace.environment_store().expect("environment store");
    let loaded_child = store.load("child").expect("load child environment");
    let loaded_child_values = values_by_key(&loaded_child.values);
    assert_eq!(
        loaded_child_values.get("baseUrl").map(String::as_str),
        Some(server.url())
    );
    assert_eq!(
        loaded_child_values.get("token").map(String::as_str),
        Some("bruno-secret-token")
    );
    assert_eq!(
        loaded_child_values.get("note").map(String::as_str),
        Some("child")
    );
    assert_eq!(loaded_child.secrets.len(), 1);
    assert_eq!(loaded_child.secrets[0].key, "apiKey");

    let before_run = snapshot(root);
    let list_run = run_cli(
        root,
        &[
            "run",
            "Users/List.ferro.json",
            "--workspace",
            path_arg(root),
            "--env",
            "child",
            "--json",
        ],
    );
    assert_eq!(list_run.code, 0, "stderr: {}", list_run.stderr);
    assert!(list_run.stderr.is_empty(), "stderr: {}", list_run.stderr);
    assert!(!has_ansi(&list_run.stdout));
    assert_eq!(snapshot(root), before_run);
    let list_report = parse_json(&list_run.stdout);
    assert_eq!(list_report["ok"], true);
    assert_eq!(list_report["environment"], "child");
    assert_eq!(
        list_report["summary"],
        json!({"total": 1, "succeeded": 1, "failed": 0})
    );
    assert_eq!(list_report["results"][0]["response"]["status"], 200);

    let graph_run = run_cli(
        root,
        &[
            "run",
            "Graph.ferro.json",
            "--workspace",
            path_arg(root),
            "--env",
            "child",
            "--json",
        ],
    );
    assert_eq!(graph_run.code, 0, "stderr: {}", graph_run.stderr);
    assert!(graph_run.stderr.is_empty(), "stderr: {}", graph_run.stderr);
    assert!(!has_ansi(&graph_run.stdout));
    assert_eq!(snapshot(root), before_run);
    let graph_report = parse_json(&graph_run.stdout);
    assert_eq!(graph_report["ok"], true);
    assert_eq!(graph_report["environment"], "child");
    assert_eq!(
        graph_report["summary"],
        json!({"total": 1, "succeeded": 1, "failed": 0})
    );
    assert_eq!(graph_report["results"][0]["response"]["status"], 200);

    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    let list_sent = &requests[0];
    assert_eq!(list_sent.method, "GET");
    assert_eq!(list_sent.target, "/users");
    assert_eq!(header_value(list_sent, "x-collection"), Some("yes"));
    assert_eq!(header_value(list_sent, "x-folder"), Some("yes"));
    assert_eq!(header_value(list_sent, "accept"), Some("application/json"));
    assert_eq!(
        header_value(list_sent, "authorization"),
        Some("Bearer bruno-secret-token")
    );
    assert!(list_sent.body.is_empty());

    let graph_sent = &requests[1];
    assert_eq!(graph_sent.method, "POST");
    assert_eq!(graph_sent.target, "/graphql");
    assert_eq!(
        header_value(graph_sent, "content-type"),
        Some("application/json")
    );
    assert_eq!(header_value(graph_sent, "x-collection"), Some("yes"));
    assert_eq!(
        header_value(graph_sent, "authorization"),
        Some("Bearer bruno-secret-token")
    );
    assert_eq!(
        String::from_utf8(graph_sent.body.clone()).expect("body text"),
        r#"{"query":"query {\n  ping\n}","variables":{"id":1}}"#
    );
}

#[test]
fn bruno_single_request_and_environment_parse_from_files_and_pasted_text() {
    let fixture = tempfile::tempdir().expect("Bruno fixture");
    let root = fixture.path();
    let request_text = r#"meta {
  name: Ping
  type: http
}

post {
  url: {{baseUrl}}/ping
  auth: bearer
}

headers {
  X-One: 1
  ~X-Two: 2
}

auth:bearer {
  token: {{token}}
}

body:json {
  {"hello":"world"}
}
"#;
    write_text(root, "ping.bru", request_text);
    let from_file = parse_file(&root.join("ping.bru")).expect("parse .bru request file");
    assert_eq!(from_file.format, ImportFormat::Bruno);
    assert_eq!(from_file.source_name, "Ping");
    assert_eq!(from_file.requests.len(), 1);
    assert!(from_file.environments.is_empty());
    assert!(from_file.warnings.is_empty());
    let request = &from_file.requests[0];
    assert_eq!(request.folder, "");
    assert_eq!(request.name, "Ping");
    assert_eq!(request.request.method, HttpMethod::Post);
    assert_eq!(request.request.url, "{{baseUrl}}/ping");
    assert_eq!(request.request.headers.len(), 2);
    assert_eq!(request.request.headers[0].key, "X-One");
    assert!(request.request.headers[0].enabled);
    assert_eq!(request.request.headers[1].key, "X-Two");
    assert!(!request.request.headers[1].enabled);
    assert_eq!(
        request.request.auth,
        AuthConfig::Bearer {
            token: "{{token}}".to_owned()
        }
    );
    assert_eq!(
        request.request.body,
        RequestBody::Json {
            raw: r#"{"hello":"world"}"#.to_owned()
        }
    );

    let pasted = parse_document(request_text, None).expect("parse pasted Bruno request");
    assert_eq!(pasted.format, ImportFormat::Bruno);
    assert_eq!(pasted.source_name, "Ping");
    assert_eq!(pasted.requests.len(), 1);
    assert_eq!(pasted.requests[0].request.method, HttpMethod::Post);
    assert_eq!(pasted.requests[0].request.url, "{{baseUrl}}/ping");
    assert_eq!(pasted.requests[0].request.body, request.request.body);

    let environment_text = r#"extends: base

vars {
  baseUrl: https://staging.example.test
  region: eu
}

vars:secret [
  apiKey,
  other
]
"#;
    write_text(root, "staging.bru", environment_text);
    let env_file = parse_file(&root.join("staging.bru")).expect("parse .bru environment file");
    assert_eq!(env_file.format, ImportFormat::Bruno);
    assert_eq!(env_file.source_name, "staging");
    assert!(env_file.requests.is_empty());
    assert_eq!(env_file.environments.len(), 1);
    let environment = &env_file.environments[0];
    assert_eq!(environment.name, "staging");
    assert_eq!(environment.values.len(), 2);
    let values = values_by_key(&environment.values);
    assert_eq!(
        values.get("baseUrl").map(String::as_str),
        Some("https://staging.example.test")
    );
    assert_eq!(values.get("region").map(String::as_str), Some("eu"));
    let secret_keys: Vec<&str> = environment
        .secrets
        .iter()
        .map(|secret| secret.key.as_str())
        .collect();
    assert_eq!(secret_keys, vec!["apiKey", "other"]);
    assert!(
        environment
            .secrets
            .iter()
            .all(|secret| secret.value.is_empty() && secret.enabled)
    );
    assert_eq!(env_file.warnings.len(), 1);
    assert_eq!(env_file.warnings[0].path, "staging");
    assert_eq!(
        env_file.warnings[0].message,
        "Environment inheritance is only resolved when importing the whole collection"
    );

    let pasted_env =
        parse_document(environment_text, Some("prod.bru")).expect("parse pasted environment");
    assert_eq!(pasted_env.format, ImportFormat::Bruno);
    assert_eq!(pasted_env.source_name, "prod");
    assert_eq!(pasted_env.environments[0].name, "prod");
    assert_eq!(pasted_env.environments[0].secrets.len(), 2);
    assert_eq!(pasted_env.warnings.len(), 1);
    assert_eq!(pasted_env.warnings[0].path, "prod");
}

#[test]
fn postman_graphql_collection_maps_to_native_graphql_and_runs() {
    let server = TestServer::start(vec![(
        "/graphql",
        ResponseSpec::text(200, r#"{"data":{"viewer":{"id":"1"}}}"#)
            .header("Content-Type", "application/json"),
    )]);
    let collection = json!({
        "info": {
            "name": "Postman GQL",
            "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
        },
        "item": [{
            "name": "Viewer",
            "request": {
                "method": "POST",
                "header": [{"key": "X-Postman", "value": "yes", "type": "text"}],
                "url": "{{baseUrl}}/graphql",
                "body": {
                    "mode": "graphql",
                    "graphql": {
                        "query": "query Viewer($id: ID!) { viewer(id: $id) { id } }",
                        "variables": "{\"id\":1}",
                        "operationName": "Viewer"
                    }
                }
            }
        }]
    });
    let text = serde_json::to_string_pretty(&collection).expect("collection JSON");
    let plan = parse_document(&text, Some("collection.postman_collection.json"))
        .expect("parse Postman collection");
    assert_eq!(plan.format, ImportFormat::Postman);
    assert_eq!(plan.source_name, "Postman GQL");
    assert_eq!(plan.requests.len(), 1);
    let planned = &plan.requests[0];
    assert_eq!(planned.folder, "");
    assert_eq!(planned.name, "Viewer");
    assert_eq!(planned.request.method, HttpMethod::Post);
    assert_eq!(planned.request.url, "{{baseUrl}}/graphql");
    assert_eq!(planned.request.headers.len(), 1);
    assert_eq!(planned.request.headers[0].key, "X-Postman");
    assert_eq!(planned.request.headers[0].value, "yes");
    assert_eq!(
        planned.request.body,
        RequestBody::Graphql {
            query: "query Viewer($id: ID!) { viewer(id: $id) { id } }".to_owned(),
            variables: r#"{"id":1}"#.to_owned(),
            operation_name: "Viewer".to_owned(),
        }
    );

    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Postman WS", None);
    let (workspace, _) = Workspace::open(root, |_| {}).expect("open workspace");
    let applied = apply(&workspace, &plan, &apply_input(false)).expect("apply Postman import");
    assert_eq!(applied.created, 1);
    assert_eq!(applied.overwritten, 0);
    assert_eq!(applied.skipped, 0);
    assert!(applied.environments.is_empty());
    assert!(applied.errors.is_empty(), "errors: {:?}", applied.errors);
    let first = applied.first_request.expect("first request");
    assert_eq!(first, "Viewer.ferro.json");
    let loaded = workspace
        .files()
        .load(&first)
        .expect("load imported request");
    assert_eq!(
        loaded.request.body,
        RequestBody::Graphql {
            query: "query Viewer($id: ID!) { viewer(id: $id) { id } }".to_owned(),
            variables: r#"{"id":1}"#.to_owned(),
            operation_name: "Viewer".to_owned(),
        }
    );

    let before = snapshot(root);
    let base_var = format!("baseUrl={}", server.url());
    let run = run_cli(
        root,
        &[
            "run",
            first.as_str(),
            "--workspace",
            path_arg(root),
            "--var",
            &base_var,
            "--json",
        ],
    );
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    assert!(!has_ansi(&run.stdout));
    assert_eq!(snapshot(root), before);
    let report = parse_json(&run.stdout);
    assert_eq!(report["ok"], true);
    assert_eq!(report["environment"], Value::Null);
    assert_eq!(
        report["summary"],
        json!({"total": 1, "succeeded": 1, "failed": 0})
    );
    assert_eq!(report["results"][0]["response"]["status"], 200);

    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    let sent = &requests[0];
    assert_eq!(sent.method, "POST");
    assert_eq!(sent.target, "/graphql");
    assert_eq!(header_value(sent, "content-type"), Some("application/json"));
    assert_eq!(header_value(sent, "x-postman"), Some("yes"));
    assert_eq!(
        String::from_utf8(sent.body.clone()).expect("body text"),
        r#"{"query":"query Viewer($id: ID!) { viewer(id: $id) { id } }","operationName":"Viewer","variables":{"id":1}}"#
    );
}

#[test]
fn import_parse_file_enforces_limits_and_rejects_invalid_sources() {
    let fixture = tempfile::tempdir().expect("fixture");
    let root = fixture.path();

    let error = parse_document("\u{feff}  \n", None).expect_err("empty source");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(error.message, "The import source is empty");

    let invalid_utf8 = root.join("invalid.json");
    fs::write(&invalid_utf8, [0xff_u8, 0xfe]).expect("write invalid UTF-8");
    let error = parse_file(&invalid_utf8).expect_err("invalid UTF-8");
    assert_eq!(error.code, ErrorCode::Parse);
    assert_eq!(error.message, "The import file is not valid UTF-8 text");

    let oversized = root.join("oversized.json");
    let file = fs::File::create(&oversized).expect("create oversized placeholder");
    file.set_len(MAX_IMPORT_BYTES + 1).expect("set file length");
    drop(file);
    let error = parse_file(&oversized).expect_err("oversized file");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(error.message, "The import file is too large");
    assert_eq!(error.detail.as_deref(), Some("Limit: 20 MiB"));

    let not_bruno = root.join("not-a-collection");
    fs::create_dir_all(&not_bruno).expect("create folder");
    fs::write(not_bruno.join("readme.md"), "hello").expect("write readme");
    let error = parse_file(&not_bruno).expect_err("folder without .bru files");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(
        error.message,
        "Choose a Bruno collection folder that contains .bru files"
    );

    let invalid_bru = root.join("notes.bru");
    fs::write(&invalid_bru, "hello world").expect("write invalid .bru");
    let error = parse_file(&invalid_bru).expect_err("invalid .bru file");
    assert_eq!(error.code, ErrorCode::Parse);
    assert_eq!(
        error.message,
        "The .bru file is not a Bruno request or environment"
    );
}
