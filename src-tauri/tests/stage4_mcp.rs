//! Black-box integration tests for the `ferro mcp` stdio server contract.

mod support;

use std::fs;
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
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

fn tool_error(message: &Value) -> &Value {
    let result = tool_result(message);
    assert_eq!(result["isError"], true, "expected a tool error: {message}");
    let report = &result["structuredContent"];
    assert_eq!(report["schemaVersion"], 1);
    assert_eq!(report["ok"], false);
    assert!(
        report["error"]["message"]
            .as_str()
            .is_some_and(|text| !text.is_empty())
    );
    report
}

fn assert_legacy_result(result: &Value) {
    assert!(
        result.get("resultType").is_none(),
        "legacy result has resultType"
    );
    assert!(result.get("_meta").is_none(), "legacy result has _meta");
}

fn assert_modern_result(result: &Value) {
    assert_eq!(result["resultType"], "complete");
    assert_eq!(
        result["_meta"]["io.modelcontextprotocol/serverInfo"]["name"],
        "ferro"
    );
    assert!(
        result["_meta"]["io.modelcontextprotocol/serverInfo"]["version"]
            .as_str()
            .is_some_and(|version| !version.is_empty())
    );
}

fn assert_schema_is_closed(tool: &Value) {
    let schema = &tool["inputSchema"];
    assert_eq!(schema["type"], "object", "tool: {tool}");
    assert_eq!(schema["additionalProperties"], false, "tool: {tool}");
    assert!(schema.get("$schema").is_none(), "tool: {tool}");
    assert!(
        tool["title"]
            .as_str()
            .is_some_and(|title| !title.is_empty()),
        "tool: {tool}"
    );
    assert!(
        tool["description"]
            .as_str()
            .is_some_and(|text| !text.is_empty()),
        "tool: {tool}"
    );
    for key in [
        "readOnlyHint",
        "destructiveHint",
        "idempotentHint",
        "openWorldHint",
    ] {
        assert!(
            tool["annotations"][key].is_boolean(),
            "missing {key}: {tool}"
        );
    }
}

fn root_variants(root: &Path) -> Vec<String> {
    let mut variants = Vec::new();
    let raw = root.to_string_lossy().into_owned();
    variants.push(raw.clone());
    variants.push(raw.replace('\\', "/"));
    if let Ok(canonical) = fs::canonicalize(root) {
        let canonical = canonical.to_string_lossy().into_owned();
        variants.push(canonical.clone());
        variants.push(canonical.replace('\\', "/"));
        let stripped = canonical
            .strip_prefix("\\\\?\\")
            .unwrap_or(&canonical)
            .to_owned();
        variants.push(stripped.clone());
        variants.push(stripped.replace('\\', "/"));
    }
    variants.sort_by(|left, right| right.len().cmp(&left.len()).then_with(|| left.cmp(right)));
    variants.dedup();
    variants.retain(|variant| variant.len() > 3);
    variants
}

fn assert_no_root(text: &str, root: &Path) {
    for variant in root_variants(root) {
        assert!(
            !text.contains(&variant),
            "response leaked workspace root {variant:?}: {text}"
        );
    }
}

#[test]
fn mcp_legacy_handshake_versions_and_pre_init_errors() {
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Legacy WS", None);
    write_request(
        root,
        "req.ferro.json",
        "GET",
        "https://example.test/",
        json!({}),
    );

    let lines = vec![
        rpc(1, "ping", None),
        rpc(2, "tools/list", None),
        initialize(3, "2024-11-05"),
        notification("notifications/initialized"),
        initialize(4, "2025-03-26"),
        initialize(5, "2025-06-18"),
        initialize(6, "2025-11-25"),
        initialize(7, "1999-01-01"),
        initialize(8, "2026-07-28"),
        rpc(9, "tools/list", None),
        legacy_call(10, "workspace_tree", json!({})),
        rpc(11, "ping", Some(json!({}))),
    ];
    let run = run_mcp(root, Some(root), false, &lines_input(&lines));
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    assert!(!has_ansi(&run.stdout));

    let messages = parse_messages(&run.stdout);
    assert_eq!(messages.len(), 11, "notifications must not get a response");

    let ping_before = response_for(&messages, 1);
    assert_eq!(ping_before["result"], json!({}));

    let pre_init = response_for(&messages, 2);
    assert!(pre_init.get("result").is_none());
    assert_eq!(pre_init["error"]["code"], -32002);
    assert_eq!(pre_init["error"]["message"], "Server not initialized");

    for (id, requested) in [
        (3, "2024-11-05"),
        (4, "2025-03-26"),
        (5, "2025-06-18"),
        (6, "2025-11-25"),
    ] {
        let response = response_for(&messages, id);
        let result = &response["result"];
        assert_legacy_result(result);
        assert_eq!(result["protocolVersion"], requested);
        assert_eq!(result["capabilities"], json!({"tools": {}}));
        assert_eq!(result["serverInfo"]["name"], "ferro");
        assert!(
            result["serverInfo"]["version"]
                .as_str()
                .is_some_and(|version| !version.is_empty())
        );
        assert!(
            result["instructions"]
                .as_str()
                .is_some_and(|text| !text.is_empty())
        );
    }

    for id in [7, 8] {
        let response = response_for(&messages, id);
        assert_eq!(response["result"]["protocolVersion"], "2025-11-25");
    }

    let list = response_for(&messages, 9);
    let list_result = &list["result"];
    assert_legacy_result(list_result);
    assert_eq!(list_result["tools"].as_array().expect("tools").len(), 4);

    let tree = response_for(&messages, 10);
    let tree_result = tool_result(tree);
    assert_legacy_result(tree_result);
    assert_eq!(tree_result["isError"], false);
    assert_eq!(tree_result["content"][0]["type"], "text");
    assert_eq!(tree_result["structuredContent"]["workspace"], "Legacy WS");

    let ping_after = response_for(&messages, 11);
    assert_eq!(ping_after["result"], json!({}));
}

#[test]
fn mcp_tools_list_order_schemas_and_annotations() {
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Tools WS", None);
    write_request(
        root,
        "req.ferro.json",
        "GET",
        "https://example.test/",
        json!({}),
    );

    let lines = vec![
        initialize(1, "2025-11-25"),
        rpc(2, "tools/list", None),
        legacy_call(3, "workspace_tree", json!({"extra": true})),
        legacy_call(4, "does_not_exist", json!({})),
        legacy_call(5, "request_get", json!({})),
        rpc(6, "tools/list", Some(json!({"unknown": 1}))),
        rpc(7, "tools/list", Some(json!({"cursor": "abc"}))),
        rpc(
            8,
            "tools/call",
            Some(json!({"name": "workspace_tree", "extra": true})),
        ),
        rpc(9, "tools/call", Some(json!({"arguments": {}}))),
    ];
    let run = run_mcp(root, Some(root), false, &lines_input(&lines));
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty());
    let messages = parse_messages(&run.stdout);
    assert_eq!(messages.len(), 9);

    let list = response_for(&messages, 2);
    let result = &list["result"];
    assert_legacy_result(result);
    let tools = result["tools"].as_array().expect("tools array");
    let names: Vec<&str> = tools
        .iter()
        .map(|tool| tool["name"].as_str().expect("tool name"))
        .collect();
    assert_eq!(
        names,
        vec![
            "workspace_tree",
            "request_get",
            "environments_list",
            "request_run"
        ]
    );
    for tool in tools {
        assert_schema_is_closed(tool);
    }

    let read_only_annotations = json!({
        "readOnlyHint": true,
        "destructiveHint": false,
        "idempotentHint": true,
        "openWorldHint": false
    });
    for index in [0, 1, 2] {
        assert_eq!(tools[index]["annotations"], read_only_annotations);
    }
    let run_tool = &tools[3];
    assert_eq!(
        run_tool["annotations"],
        json!({
            "readOnlyHint": false,
            "destructiveHint": true,
            "idempotentHint": false,
            "openWorldHint": true
        })
    );
    let description = run_tool["description"].as_str().expect("description");
    assert!(description.contains("side effects"));
    assert!(description.contains("approval"));
    let run_schema = &run_tool["inputSchema"];
    assert_eq!(run_schema["required"], json!(["path"]));
    assert_eq!(run_schema["additionalProperties"], false);
    assert_eq!(run_schema["properties"]["path"]["type"], "string");
    assert_eq!(
        run_schema["properties"]["environment"]["type"],
        json!(["string", "null"])
    );
    assert_eq!(run_schema["properties"]["variables"]["type"], "object");
    assert_eq!(run_schema["properties"]["variables"]["maxProperties"], 64);
    assert_eq!(
        run_schema["properties"]["variables"]["additionalProperties"]["type"],
        "string"
    );
    let get_schema = &tools[1]["inputSchema"];
    assert_eq!(get_schema["required"], json!(["path"]));
    assert_eq!(get_schema["properties"]["path"]["type"], "string");
    assert_eq!(
        get_schema["properties"]
            .as_object()
            .expect("properties")
            .len(),
        1
    );
    for index in [0, 2] {
        assert_eq!(
            tools[index]["inputSchema"]["properties"],
            json!({}),
            "tool {index} must take no arguments"
        );
    }

    assert_eq!(response_for(&messages, 3)["error"]["code"], -32602);
    assert!(
        response_for(&messages, 3)["error"]["message"]
            .as_str()
            .is_some_and(|text| text.contains("Unexpected argument"))
    );
    assert_eq!(response_for(&messages, 4)["error"]["code"], -32602);
    assert!(
        response_for(&messages, 4)["error"]["message"]
            .as_str()
            .is_some_and(|text| text.contains("Unknown tool: does_not_exist"))
    );
    assert_eq!(response_for(&messages, 5)["error"]["code"], -32602);
    assert!(
        response_for(&messages, 5)["error"]["message"]
            .as_str()
            .is_some_and(|text| text.contains("Missing required argument 'path'"))
    );
    assert_eq!(response_for(&messages, 6)["error"]["code"], -32602);
    assert_eq!(
        response_for(&messages, 7)["result"]["tools"]
            .as_array()
            .expect("tools")
            .len(),
        4
    );
    assert_eq!(response_for(&messages, 8)["error"]["code"], -32602);
    assert_eq!(response_for(&messages, 9)["error"]["code"], -32602);
}

#[test]
fn mcp_framing_errors_oversized_line_and_eof() {
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Framing WS", None);

    let mut input = Vec::new();
    input.extend_from_slice(b"\n");
    input.extend_from_slice(b"   \r\n");
    input.extend_from_slice(b"{ not json\n");
    input.extend_from_slice(b"[]\n");
    input.extend_from_slice(br#"{"jsonrpc":"1.0","id":1,"method":"ping"}"#);
    input.push(b'\n');
    input.extend_from_slice(br#"{"jsonrpc":"2.0","id":2}"#);
    input.push(b'\n');
    input.extend_from_slice(br#"{"jsonrpc":"2.0","id":null,"method":"ping"}"#);
    input.push(b'\n');
    input.extend_from_slice(&[0xff, 0xfe, b'\n']);
    let mut oversized = String::from(r#"{"jsonrpc":"2.0","id":90,"method":"ping","pad":""#);
    oversized.push_str(&"x".repeat(1024 * 1024));
    oversized.push_str(r#""}"#);
    oversized.push('\n');
    input.extend_from_slice(oversized.as_bytes());
    input.extend_from_slice(initialize(10, "2025-11-25").as_bytes());
    input.push(b'\n');
    input.extend_from_slice(rpc(11, "resources/list", None).as_bytes());
    input.push(b'\n');
    input.extend_from_slice(rpc(12, "ping", None).as_bytes());
    input.push(b'\n');
    input.extend_from_slice(rpc(13, "ping", None).as_bytes());

    let run = run_mcp(root, Some(root), false, &input);
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    let messages = parse_messages(&run.stdout);
    assert_eq!(messages.len(), 11);

    assert_eq!(messages[0]["id"], Value::Null);
    assert_eq!(messages[0]["error"]["code"], -32700);

    assert_eq!(messages[1]["id"], Value::Null);
    assert_eq!(messages[1]["error"]["code"], -32600);

    assert_eq!(messages[2]["id"], 1);
    assert_eq!(messages[2]["error"]["code"], -32600);

    assert_eq!(messages[3]["id"], 2);
    assert_eq!(messages[3]["error"]["code"], -32600);

    assert_eq!(messages[4]["id"], Value::Null);
    assert_eq!(messages[4]["error"]["code"], -32600);

    assert_eq!(messages[5]["id"], Value::Null);
    assert_eq!(messages[5]["error"]["code"], -32700);
    assert!(
        messages[5]["error"]["message"]
            .as_str()
            .is_some_and(|text| text.contains("UTF-8"))
    );

    assert_eq!(messages[6]["id"], Value::Null);
    assert_eq!(messages[6]["error"]["code"], -32600);
    assert!(
        messages[6]["error"]["message"]
            .as_str()
            .is_some_and(|text| text.contains("maximum message size"))
    );

    assert_eq!(messages[7]["id"], 10);
    assert_eq!(messages[7]["result"]["protocolVersion"], "2025-11-25");

    assert_eq!(messages[8]["id"], 11);
    assert_eq!(messages[8]["error"]["code"], -32601);

    assert_eq!(messages[9]["id"], 12);
    assert_eq!(messages[9]["result"], json!({}));

    assert_eq!(messages[10]["id"], 13);
    assert_eq!(messages[10]["result"], json!({}));
}

#[test]
fn mcp_modern_discover_validation_and_stateless_calls() {
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Modern WS", None);
    write_request(
        root,
        "req.ferro.json",
        "GET",
        "https://example.test/",
        json!({}),
    );

    let lines = vec![
        rpc(
            1,
            "tools/list",
            Some(json!({
                "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}
            })),
        ),
        rpc(
            2,
            "tools/list",
            Some(json!({
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": []
                }
            })),
        ),
        rpc(
            3,
            "tools/list",
            Some(json!({
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": 20260728,
                    "io.modelcontextprotocol/clientCapabilities": {}
                }
            })),
        ),
        rpc(
            4,
            "server/discover",
            Some(json!({
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "1900-01-01",
                    "io.modelcontextprotocol/clientCapabilities": {}
                }
            })),
        ),
        modern_rpc(5, "server/discover", json!({})),
        modern_rpc(6, "tools/list", json!({})),
        modern_call(7, "workspace_tree", json!({})),
        modern_rpc(8, "ping", json!({})),
        rpc(9, "tools/list", None),
        modern_rpc(10, "resources/list", json!({})),
        modern_rpc(11, "server/discover", json!({"extra": true})),
    ];
    let run = run_mcp(root, Some(root), false, &lines_input(&lines));
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty());
    let messages = parse_messages(&run.stdout);
    assert_eq!(messages.len(), 11);

    for id in [1, 2, 3] {
        let response = response_for(&messages, id);
        assert!(response.get("result").is_none(), "id: {id}");
        assert_eq!(response["error"]["code"], -32602, "id: {id}");
    }

    let unsupported = response_for(&messages, 4);
    assert!(unsupported.get("result").is_none());
    assert_eq!(unsupported["error"]["code"], -32022);
    assert_eq!(
        unsupported["error"]["message"],
        "Unsupported protocol version"
    );
    assert_eq!(
        unsupported["error"]["data"],
        json!({"supported": ["2026-07-28"], "requested": "1900-01-01"})
    );

    let discover = &response_for(&messages, 5)["result"];
    assert_modern_result(discover);
    assert_eq!(discover["supportedVersions"], json!(["2026-07-28"]));
    assert_eq!(discover["capabilities"], json!({"tools": {}}));
    assert!(discover["capabilities"].get("resources").is_none());
    assert!(discover["capabilities"].get("prompts").is_none());
    assert!(
        discover["instructions"]
            .as_str()
            .is_some_and(|text| !text.is_empty())
    );

    let list = &response_for(&messages, 6)["result"];
    assert_modern_result(list);
    assert_eq!(list["tools"].as_array().expect("tools").len(), 4);

    let tree = &response_for(&messages, 7)["result"];
    assert_modern_result(tree);
    assert_eq!(tree["isError"], false);
    let text = tree["content"][0]["text"].as_str().expect("text");
    let parsed: Value = serde_json::from_str(text).expect("text JSON");
    assert_eq!(parsed, tree["structuredContent"]);
    assert_eq!(tree["structuredContent"]["workspace"], "Modern WS");
    assert_eq!(tree["structuredContent"]["requestCount"], 1);

    let ping = &response_for(&messages, 8)["result"];
    assert_modern_result(ping);

    let legacy_after_modern = response_for(&messages, 9);
    assert_eq!(legacy_after_modern["error"]["code"], -32002);

    assert_eq!(response_for(&messages, 10)["error"]["code"], -32601);
    assert_eq!(response_for(&messages, 11)["error"]["code"], -32602);
}

#[test]
fn mcp_inspection_tools_sanitize_and_stay_in_workspace() {
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Inspect WS", Some("dev"));
    write_environment(
        root,
        "dev",
        &[
            ("baseUrl", "https://api.example.test", true),
            ("disabled", "public-disabled-value", false),
        ],
        &[
            ("token", "env-secret-value", true),
            ("unused", "another-secret-value", true),
        ],
    );
    write_environment(
        root,
        "staging",
        &[("baseUrl", "https://staging.example.test", true)],
        &[("token", "staging-token-secret", true)],
    );
    write_request(
        root,
        "requests/user.ferro.json",
        "POST",
        "{{baseUrl}}/users/{{id}}",
        json!({
            "description": "Fetch a user",
            "settings": {"timeoutMs": 2500, "followRedirects": false},
            "auth": {"type": "bearer", "token": "super-secret-token"},
            "params": [
                {"key": "expand", "value": "param-secret", "enabled": true},
                {"key": "debug", "value": "hidden", "enabled": false}
            ],
            "headers": [
                {"key": "Authorization", "value": "Bearer header-secret", "enabled": true},
                {"key": "X-Custom", "value": "header-value", "enabled": true}
            ],
            "body": {"type": "json", "raw": "{\"password\":\"body-secret\"}"}
        }),
    );
    write_request(
        root,
        "health.ferro.json",
        "GET",
        "https://example.test/health",
        json!({}),
    );
    write_text(root, "notes.txt", "notes");
    fs::create_dir_all(root.join("folder")).expect("folder");
    let before = snapshot(root);

    let absolute = root.join("requests/user.ferro.json");
    let absolute = absolute.to_string_lossy().into_owned();
    let guard_cases = [
        (5, "../escape.ferro.json", "PATH_NOT_ALLOWED"),
        (6, absolute.as_str(), "PATH_NOT_ALLOWED"),
        (7, "folder", "PATH_NOT_ALLOWED"),
        (8, "notes.txt", "PATH_NOT_ALLOWED"),
        (9, ".ferroapi/workspace.json", "PATH_NOT_ALLOWED"),
        (10, "missing.ferro.json", "NOT_FOUND"),
    ];
    let mut lines = vec![
        initialize(1, "2025-11-25"),
        legacy_call(2, "workspace_tree", json!({})),
        legacy_call(
            3,
            "request_get",
            json!({"path": "requests/user.ferro.json"}),
        ),
        legacy_call(4, "environments_list", json!({})),
    ];
    for (id, path, _) in &guard_cases {
        lines.push(legacy_call(*id, "request_get", json!({"path": path})));
    }
    lines.push(legacy_call(11, "request_get", json!({"path": 5})));
    lines.push(legacy_call(
        12,
        "request_get",
        json!({"path": "requests/user.ferro.json", "x": 1}),
    ));
    lines.push(legacy_call(13, "environments_list", json!({"x": 1})));

    let run = run_mcp(root, Some(root), false, &lines_input(&lines));
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty());
    assert!(!has_ansi(&run.stdout));
    assert_eq!(
        snapshot(root),
        before,
        "inspection must not modify the workspace"
    );
    let messages = parse_messages(&run.stdout);
    assert_eq!(messages.len(), 13);

    let tree_message = response_for(&messages, 2);
    let tree = tool_result(tree_message);
    assert_eq!(tree["isError"], false);
    let tree_view = &tree["structuredContent"];
    assert_eq!(tree_view["schemaVersion"], 1);
    assert_eq!(tree_view["workspace"], "Inspect WS");
    assert_eq!(tree_view["requestCount"], 2);
    assert_eq!(tree_view["truncated"], false);
    assert!(tree_view.get("root").is_none());
    let nodes = tree_view["nodes"].as_array().expect("nodes");
    assert_eq!(nodes.len(), 2);
    assert_eq!(nodes[0]["kind"], "folder");
    assert_eq!(nodes[0]["path"], "requests");
    assert_eq!(nodes[0]["children"][0]["path"], "requests/user.ferro.json");
    assert_eq!(nodes[0]["children"][0]["name"], "user");
    assert_eq!(nodes[0]["children"][0]["kind"], "request");
    assert_eq!(nodes[1]["path"], "health.ferro.json");
    assert_eq!(nodes[1]["name"], "health");
    assert_no_root(&serde_json::to_string(tree_message).expect("string"), root);

    let get_message = response_for(&messages, 3);
    let get = tool_result(get_message);
    assert_eq!(get["isError"], false);
    let view = &get["structuredContent"];
    assert_eq!(view["schemaVersion"], 1);
    assert_eq!(view["path"], "requests/user.ferro.json");
    assert_eq!(view["name"], "user");
    assert_eq!(view["method"], "POST");
    assert_eq!(view["transport"], "http");
    assert_eq!(view["url"], "{{baseUrl}}/users/{{id}}");
    assert_eq!(view["description"], "Fetch a user");
    assert_eq!(
        view["settings"],
        json!({"timeoutMs": 2500, "followRedirects": false})
    );
    assert_eq!(view["auth"], json!({"type": "bearer"}));
    assert_eq!(
        view["params"],
        json!([
            {"key": "expand", "enabled": true},
            {"key": "debug", "enabled": false}
        ])
    );
    assert_eq!(
        view["headers"],
        json!([
            {"key": "Authorization", "enabled": true},
            {"key": "X-Custom", "enabled": true}
        ])
    );
    assert_eq!(view["body"], json!({"type": "json", "byteLength": 26}));
    for field in ["params", "headers"] {
        for item in view[field].as_array().expect("array") {
            assert_eq!(
                item.as_object().expect("object").len(),
                2,
                "only key and enabled are allowed"
            );
        }
    }
    assert!(view.get("body").expect("body").get("raw").is_none());
    assert!(view["auth"].get("token").is_none());
    let get_text = serde_json::to_string(get_message).expect("string");
    for secret in [
        "super-secret-token",
        "Bearer header-secret",
        "header-secret",
        "header-value",
        "param-secret",
        "body-secret",
        "hidden",
        "env-secret-value",
        "another-secret-value",
        "password",
    ] {
        assert!(!get_text.contains(secret), "request_get leaked: {secret}");
    }

    let env_message = response_for(&messages, 4);
    let env_result = tool_result(env_message);
    assert_eq!(env_result["isError"], false);
    let env_view = &env_result["structuredContent"];
    assert_eq!(env_view["schemaVersion"], 1);
    assert_eq!(env_view["defaultEnvironment"], "dev");
    assert_eq!(
        env_view["environments"],
        json!([
            {"name": "dev", "valueCount": 2, "secretCount": 2},
            {"name": "staging", "valueCount": 1, "secretCount": 1}
        ])
    );
    let env_text = serde_json::to_string(env_message).expect("string");
    for secret in [
        "https://api.example.test",
        "public-disabled-value",
        "env-secret-value",
        "another-secret-value",
        "https://staging.example.test",
        "staging-token-secret",
    ] {
        assert!(
            !env_text.contains(secret),
            "environments_list leaked: {secret}"
        );
    }

    for (id, path, expected_code) in guard_cases {
        let message = response_for(&messages, id);
        let report = tool_error(message);
        assert_eq!(report["error"]["code"], expected_code, "path: {path}");
        let encoded = serde_json::to_string(message).expect("string");
        assert_no_root(&encoded, root);
        assert!(
            !encoded.contains(&absolute),
            "response leaked the absolute request path: {encoded}"
        );
    }

    for id in [11, 12, 13] {
        let response = response_for(&messages, id);
        assert!(response.get("result").is_none(), "id: {id}");
        assert_eq!(response["error"]["code"], -32602, "id: {id}");
    }
}

#[test]
fn mcp_marker_discovery_and_read_only_mode() {
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Marker MCP", None);
    write_request(
        root,
        "sub/here.ferro.json",
        "GET",
        "https://example.test/here",
        json!({}),
    );
    write_request(
        root,
        "top.ferro.json",
        "GET",
        "https://example.test/top",
        json!({}),
    );
    let nested = root.join("sub/deeper");
    fs::create_dir_all(&nested).expect("nested cwd");
    let before = snapshot(root);

    let lines = vec![
        initialize(1, "2025-11-25"),
        legacy_call(2, "workspace_tree", json!({})),
        legacy_call(3, "request_get", json!({"path": "sub/here.ferro.json"})),
        legacy_call(4, "request_get", json!({"path": "here.ferro.json"})),
    ];
    let run = run_mcp(&nested, None, false, &lines_input(&lines));
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty());
    let messages = parse_messages(&run.stdout);
    assert_eq!(messages.len(), 4);

    let tree = tool_result(response_for(&messages, 2));
    let view = &tree["structuredContent"];
    assert_eq!(view["workspace"], "Marker MCP");
    assert_eq!(view["requestCount"], 2);
    let nodes = view["nodes"].as_array().expect("nodes");
    assert_eq!(nodes[0]["path"], "sub");
    assert_eq!(nodes[0]["children"][0]["path"], "sub/here.ferro.json");
    assert_eq!(nodes[1]["path"], "top.ferro.json");
    assert_no_root(
        &serde_json::to_string(response_for(&messages, 2)).expect("string"),
        root,
    );

    let found = tool_result(response_for(&messages, 3));
    assert_eq!(found["isError"], false);
    assert_eq!(found["structuredContent"]["path"], "sub/here.ferro.json");

    let relative_to_cwd = tool_error(response_for(&messages, 4));
    assert_eq!(relative_to_cwd["error"]["code"], "NOT_FOUND");

    let read_only_lines = vec![
        initialize(1, "2025-11-25"),
        rpc(2, "tools/list", None),
        legacy_call(3, "request_run", json!({"path": "top.ferro.json"})),
        legacy_call(4, "request_get", json!({"path": "top.ferro.json"})),
        modern_call(5, "request_run", json!({"path": "top.ferro.json"})),
    ];
    let read_only = run_mcp(&nested, None, true, &lines_input(&read_only_lines));
    assert_eq!(read_only.code, 0, "stderr: {}", read_only.stderr);
    assert!(read_only.stderr.is_empty());
    let read_only_messages = parse_messages(&read_only.stdout);
    assert_eq!(read_only_messages.len(), 5);
    let names: Vec<&str> = response_for(&read_only_messages, 2)["result"]["tools"]
        .as_array()
        .expect("tools")
        .iter()
        .map(|tool| tool["name"].as_str().expect("name"))
        .collect();
    assert_eq!(
        names,
        vec!["workspace_tree", "request_get", "environments_list"]
    );
    let legacy_run = response_for(&read_only_messages, 3);
    assert!(legacy_run.get("result").is_none());
    assert_eq!(legacy_run["error"]["code"], -32602);
    assert!(
        legacy_run["error"]["message"]
            .as_str()
            .is_some_and(|text| text.contains("Unknown tool: request_run"))
    );
    let get = tool_result(response_for(&read_only_messages, 4));
    assert_eq!(get["isError"], false);
    assert_eq!(get["structuredContent"]["path"], "top.ferro.json");
    assert_eq!(
        response_for(&read_only_messages, 5)["error"]["code"],
        -32602
    );

    let plain = tempfile::tempdir().expect("plain workspace");
    write_request(
        plain.path(),
        "only.ferro.json",
        "GET",
        "https://example.test/only",
        json!({}),
    );
    let plain_before = snapshot(plain.path());
    let plain_lines = vec![
        initialize(1, "2025-11-25"),
        legacy_call(2, "workspace_tree", json!({})),
    ];
    let explicit = run_mcp(
        plain.path(),
        Some(plain.path()),
        true,
        &lines_input(&plain_lines),
    );
    assert_eq!(explicit.code, 0, "stderr: {}", explicit.stderr);
    assert!(explicit.stderr.is_empty());
    let explicit_messages = parse_messages(&explicit.stdout);
    assert_eq!(explicit_messages.len(), 2);
    let plain_tree = tool_result(response_for(&explicit_messages, 2));
    let plain_view = &plain_tree["structuredContent"];
    assert!(
        plain_view["workspace"]
            .as_str()
            .is_some_and(|name| !name.is_empty())
    );
    assert_eq!(plain_view["requestCount"], 1);
    assert_eq!(plain_view["nodes"][0]["path"], "only.ferro.json");
    assert!(!plain.path().join(".ferroapi").exists());
    assert_eq!(
        snapshot(plain.path()),
        plain_before,
        "explicit workspace without a marker must stay untouched"
    );
    assert_eq!(
        snapshot(root),
        before,
        "MCP sessions must not modify the workspace"
    );
}

#[test]
fn mcp_request_run_reports_redaction_and_overrides() {
    let server = TestServer::start(vec![
        ("/ok", ResponseSpec::text(200, "ok")),
        ("/fail", ResponseSpec::text(500, "boom")),
        (
            "/echo",
            ResponseSpec::text(200, "s3cr3t-token bearer-literal")
                .header("Content-Type", "text/plain")
                .header("X-Echo", "s3cr3t-token")
                .header("X-Auth-Echo", "Bearer bearer-literal"),
        ),
        ("/override/abc", ResponseSpec::text(200, "overridden")),
        ("/override-secret", ResponseSpec::text(200, "clean")),
    ]);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Run WS", Some("dev"));
    write_environment(
        root,
        "dev",
        &[("baseUrl", server.url(), true), ("name", "envname", true)],
        &[("token", "s3cr3t-token", true)],
    );
    write_request(root, "ok.ferro.json", "GET", "{{baseUrl}}/ok", json!({}));
    write_request(
        root,
        "fail.ferro.json",
        "GET",
        "{{baseUrl}}/fail",
        json!({}),
    );
    write_request(
        root,
        "secret.ferro.json",
        "GET",
        "{{baseUrl}}/echo?key={{token}}",
        json!({"auth": {"type": "bearer", "token": "bearer-literal"}}),
    );
    write_request(
        root,
        "secret-override.ferro.json",
        "GET",
        "{{baseUrl}}/override-secret?key={{token}}",
        json!({}),
    );
    write_request(
        root,
        "override.ferro.json",
        "GET",
        "{{baseUrl}}/override/{{name}}",
        json!({}),
    );
    write_text(root, "notes.txt", "notes");
    fs::create_dir_all(root.join("folder")).expect("folder");
    let before = snapshot(root);

    let absolute = root.join("ok.ferro.json");
    let absolute = absolute.to_string_lossy().into_owned();
    let mut too_many_variables = serde_json::Map::new();
    for index in 0..=64 {
        too_many_variables.insert(format!("v{index}"), Value::String("x".to_owned()));
    }
    let oversized_value = "y".repeat(64 * 1024 + 1);

    let lines = vec![
        modern_call(1, "request_run", json!({"path": "ok.ferro.json"})),
        modern_call(
            2,
            "request_run",
            json!({"path": "fail.ferro.json", "environment": null}),
        ),
        modern_call(3, "request_run", json!({"path": "secret.ferro.json"})),
        modern_call(
            4,
            "request_run",
            json!({
                "path": "override.ferro.json",
                "variables": {"name": "abc"}
            }),
        ),
        modern_call(
            5,
            "request_run",
            json!({
                "path": "secret-override.ferro.json",
                "variables": {"token": "override-secret"}
            }),
        ),
        modern_call(
            6,
            "request_run",
            json!({"path": "../escape.ferro.json", "environment": "dev"}),
        ),
        modern_call(
            7,
            "request_run",
            json!({"path": absolute, "environment": "dev"}),
        ),
        modern_call(
            8,
            "request_run",
            json!({"path": "folder", "environment": "dev"}),
        ),
        modern_call(
            9,
            "request_run",
            json!({"path": "notes.txt", "environment": "dev"}),
        ),
        modern_call(
            10,
            "request_run",
            json!({"path": "missing.ferro.json", "environment": "dev"}),
        ),
        modern_call(
            11,
            "request_run",
            json!({"path": "ok.ferro.json", "environment": "missing"}),
        ),
        modern_call(
            12,
            "request_run",
            json!({
                "path": "ok.ferro.json",
                "environment": "dev",
                "variables": {"1bad": "x"}
            }),
        ),
        modern_call(
            13,
            "request_run",
            json!({
                "path": "ok.ferro.json",
                "environment": "dev",
                "variables": too_many_variables
            }),
        ),
        modern_call(
            14,
            "request_run",
            json!({
                "path": "ok.ferro.json",
                "environment": "dev",
                "variables": {"token": oversized_value}
            }),
        ),
        modern_call(
            15,
            "request_run",
            json!({"path": "ok.ferro.json", "environment": 5}),
        ),
        modern_call(
            16,
            "request_run",
            json!({"path": "ok.ferro.json", "variables": []}),
        ),
        modern_call(
            17,
            "request_run",
            json!({"path": "ok.ferro.json", "variables": {"a": 1}}),
        ),
        modern_call(
            18,
            "request_run",
            json!({"path": "ok.ferro.json", "url": "http://evil.test"}),
        ),
        modern_call(19, "request_run", json!({})),
        modern_call(20, "request_run", json!({"path": 5})),
    ];
    let run = run_mcp(root, Some(root), false, &lines_input(&lines));
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    assert!(!has_ansi(&run.stdout));
    assert_eq!(
        snapshot(root),
        before,
        "request_run must not modify the workspace"
    );
    let messages = parse_messages(&run.stdout);
    assert_eq!(messages.len(), 20);

    let ok_message = response_for(&messages, 1);
    let ok_result = tool_result(ok_message);
    assert_modern_result(ok_result);
    assert_eq!(ok_result["isError"], false);
    let ok_report = &ok_result["structuredContent"];
    assert_eq!(ok_report["schemaVersion"], 1);
    assert_eq!(ok_report["ok"], true);
    assert_eq!(ok_report["workspace"], "Run WS");
    assert_eq!(ok_report["environment"], "dev");
    assert_eq!(
        ok_report["summary"],
        json!({"total": 1, "succeeded": 1, "failed": 0})
    );
    let ok_item = &ok_report["results"][0];
    assert_eq!(ok_item["path"], "ok.ferro.json");
    assert_eq!(ok_item["ok"], true);
    assert_eq!(ok_item["request"]["method"], "GET");
    assert_eq!(ok_item["request"]["url"], format!("{}/ok", server.url()));
    assert_eq!(ok_item["response"]["status"], 200);
    assert_eq!(ok_item["response"]["statusText"], "OK");
    assert_eq!(ok_item["response"]["body"]["preview"], "ok");
    assert_eq!(ok_item["response"]["redacted"], false);
    assert!(ok_item.get("error").is_none());

    let fail_message = response_for(&messages, 2);
    let fail_result = tool_result(fail_message);
    assert_modern_result(fail_result);
    assert_eq!(fail_result["isError"], true);
    let fail_report = &fail_result["structuredContent"];
    assert_eq!(fail_report["ok"], false);
    assert_eq!(fail_report["environment"], "dev");
    assert_eq!(
        fail_report["summary"],
        json!({"total": 1, "succeeded": 0, "failed": 1})
    );
    let fail_item = &fail_report["results"][0];
    assert_eq!(fail_item["ok"], false);
    assert_eq!(fail_item["response"]["status"], 500);
    assert_eq!(fail_item["response"]["body"]["preview"], "boom");
    assert!(fail_item.get("error").is_none());

    let secret_result = tool_result(response_for(&messages, 3));
    assert_modern_result(secret_result);
    assert_eq!(secret_result["isError"], false);
    let secret_report = &secret_result["structuredContent"];
    let secret_response = &secret_report["results"][0]["response"];
    assert_eq!(secret_response["redacted"], true);
    assert!(
        secret_response["finalUrl"]
            .as_str()
            .is_some_and(|url| url.contains("[REDACTED]"))
    );
    assert!(
        secret_report["results"][0]["request"]["url"]
            .as_str()
            .is_some_and(|url| url.contains("[REDACTED]"))
    );
    assert_eq!(secret_response["body"]["preview"], "[REDACTED] [REDACTED]");
    assert_eq!(find_header(secret_response, "x-echo"), Some("[REDACTED]"));
    assert_eq!(
        find_header(secret_response, "x-auth-echo"),
        Some("Bearer [REDACTED]")
    );

    let override_result = tool_result(response_for(&messages, 4));
    assert_eq!(override_result["isError"], false);
    assert_eq!(
        override_result["structuredContent"]["results"][0]["response"]["body"]["preview"],
        "overridden"
    );

    let override_secret_result = tool_result(response_for(&messages, 5));
    assert_eq!(override_secret_result["isError"], false);
    let override_secret_report = &override_secret_result["structuredContent"];
    let override_secret_response = &override_secret_report["results"][0]["response"];
    assert_eq!(override_secret_response["redacted"], true);
    assert_eq!(override_secret_response["body"]["preview"], "clean");
    assert!(
        override_secret_response["finalUrl"]
            .as_str()
            .is_some_and(|url| url.contains("[REDACTED]"))
    );
    assert!(
        override_secret_report["results"][0]["request"]["url"]
            .as_str()
            .is_some_and(|url| url.contains("[REDACTED]"))
    );

    let requests = server.requests();
    assert_eq!(requests.len(), 5);
    assert_eq!(
        requests
            .iter()
            .filter(|request| request.path == "/override/abc")
            .count(),
        1
    );
    assert!(
        requests[4].target.contains("key=override-secret"),
        "variable override must reach the server: {}",
        requests[4].target
    );

    let expected_errors = [
        (6, "PATH_NOT_ALLOWED"),
        (7, "PATH_NOT_ALLOWED"),
        (8, "PATH_NOT_ALLOWED"),
        (9, "PATH_NOT_ALLOWED"),
        (10, "NOT_FOUND"),
        (11, "NOT_FOUND"),
        (12, "INVALID_INPUT"),
        (13, "INVALID_INPUT"),
        (14, "INVALID_INPUT"),
    ];
    for (id, expected_code) in expected_errors {
        let message = response_for(&messages, id);
        let report = tool_error(message);
        assert_eq!(report["error"]["code"], expected_code, "id: {id}");
        if id == 12 {
            assert!(
                report["error"]["message"]
                    .as_str()
                    .is_some_and(|text| text.contains("template variable grammar"))
            );
        }
        if id == 13 {
            assert!(
                report["error"]["message"]
                    .as_str()
                    .is_some_and(|text| text.contains("64"))
            );
        }
        if id == 14 {
            assert!(
                report["error"]["message"]
                    .as_str()
                    .is_some_and(|text| text.contains("65536"))
            );
        }
    }

    for id in 15..=20 {
        let response = response_for(&messages, id);
        assert!(response.get("result").is_none(), "id: {id}");
        assert_eq!(response["error"]["code"], -32602, "id: {id}");
    }

    assert_eq!(
        server.request_count(),
        5,
        "invalid request_run calls must not reach the network"
    );
    for secret in ["s3cr3t-token", "bearer-literal", "override-secret", "yyyy"] {
        assert!(!run.stdout.contains(secret), "leaked value: {secret}");
    }
}

#[test]
fn mcp_request_run_strips_cookies_and_redacts_binary_previews() {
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
        "binary.ferro.json",
        "GET",
        "{{baseUrl}}/binary",
        json!({}),
    );
    write_request(
        root,
        "cookies.ferro.json",
        "GET",
        "{{baseUrl}}/cookies",
        json!({}),
    );
    let before = snapshot(root);

    let lines = vec![
        modern_call(
            1,
            "request_run",
            json!({"path": "binary.ferro.json", "environment": "dev"}),
        ),
        modern_call(
            2,
            "request_run",
            json!({"path": "cookies.ferro.json", "environment": "dev"}),
        ),
    ];
    let run = run_mcp(root, Some(root), false, &lines_input(&lines));
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    assert_eq!(snapshot(root), before);
    for secret in ["FAKE_COOKIE", "FAKE_COOKIE2", "s3cr3t-token"] {
        assert!(!run.stdout.contains(secret), "leaked secret: {secret}");
    }
    assert!(!run.stdout.to_ascii_lowercase().contains("set-cookie"));

    let messages = parse_messages(&run.stdout);
    assert_eq!(messages.len(), 2);

    let binary_result = tool_result(response_for(&messages, 1));
    assert_modern_result(binary_result);
    assert_eq!(binary_result["isError"], false);
    let binary_response = &binary_result["structuredContent"]["results"][0]["response"];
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

    let cookie_result = tool_result(response_for(&messages, 2));
    assert_modern_result(cookie_result);
    assert_eq!(cookie_result["isError"], false);
    let cookie_response = &cookie_result["structuredContent"]["results"][0]["response"];
    assert_eq!(cookie_response["redacted"], true);
    assert_eq!(find_header(cookie_response, "x-safe"), Some("visible"));
    let cookie_headers_bytes: u64 = cookie_response["headers"]
        .as_array()
        .expect("headers")
        .iter()
        .map(|header| {
            (header["name"].as_str().expect("name").len()
                + header["value"].as_str().expect("value").len()) as u64
        })
        .sum();
    assert_eq!(
        cookie_response["size"]["headersBytes"],
        cookie_headers_bytes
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
fn mcp_request_run_enforces_preview_and_body_limits() {
    let server = TestServer::start(vec![
        (
            "/large",
            ResponseSpec::bytes(200, vec![b'x'; 40 * 1024]).header("Content-Type", "text/plain"),
        ),
        (
            "/huge",
            ResponseSpec::bytes(200, vec![b'y'; 5 * 1024 * 1024 + 1])
                .header("Content-Type", "text/plain"),
        ),
    ]);
    let workspace = tempfile::tempdir().expect("workspace");
    let root = workspace.path();
    write_workspace(root, "Limits WS", None);
    write_environment(root, "dev", &[("baseUrl", server.url(), true)], &[]);
    write_request(
        root,
        "large.ferro.json",
        "GET",
        "{{baseUrl}}/large",
        json!({}),
    );
    write_request(
        root,
        "huge.ferro.json",
        "GET",
        "{{baseUrl}}/huge",
        json!({}),
    );
    let before = snapshot(root);

    let lines = vec![
        modern_call(
            1,
            "request_run",
            json!({"path": "large.ferro.json", "environment": "dev"}),
        ),
        modern_call(
            2,
            "request_run",
            json!({"path": "huge.ferro.json", "environment": "dev"}),
        ),
    ];
    let run = run_mcp(root, Some(root), false, &lines_input(&lines));
    assert_eq!(run.code, 0, "stderr: {}", run.stderr);
    assert!(run.stderr.is_empty(), "stderr: {}", run.stderr);
    assert_eq!(snapshot(root), before);
    let messages = parse_messages(&run.stdout);
    assert_eq!(messages.len(), 2);

    let large_result = tool_result(response_for(&messages, 1));
    assert_modern_result(large_result);
    assert_eq!(large_result["isError"], false);
    let body = &large_result["structuredContent"]["results"][0]["response"]["body"];
    assert_eq!(body["previewTruncated"], true);
    assert_eq!(body["totalBytes"], 40 * 1024);
    let preview = body["preview"].as_str().expect("preview");
    assert_eq!(preview.len(), 32 * 1024);
    assert!(preview.bytes().all(|byte| byte == b'x'));
    assert_eq!(
        large_result["structuredContent"]["results"][0]["response"]["size"]["bodyBytes"],
        40 * 1024
    );

    let huge_result = tool_result(response_for(&messages, 2));
    assert_modern_result(huge_result);
    assert_eq!(huge_result["isError"], true);
    let huge_report = &huge_result["structuredContent"];
    assert_eq!(huge_report["schemaVersion"], 1);
    assert_eq!(huge_report["ok"], false);
    let huge_item = &huge_report["results"][0];
    assert_eq!(huge_item["ok"], false);
    assert!(huge_item.get("response").is_none());
    assert_eq!(
        huge_item["error"]["code"], "RESPONSE_TOO_LARGE",
        "huge report: {huge_report}"
    );
    assert_eq!(huge_item["error"]["detail"], "Limit: 5242880 bytes");
    assert!(!run.stdout.contains("yyyyy"));
}

fn find_header<'a>(response: &'a Value, name: &str) -> Option<&'a str> {
    response["headers"]
        .as_array()?
        .iter()
        .find(|header| header["name"].as_str() == Some(name))
        .and_then(|header| header["value"].as_str())
}
