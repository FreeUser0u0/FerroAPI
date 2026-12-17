//! MCP request lifecycle, era negotiation and tool dispatch.

use serde_json::{Map, Value, json};

use crate::error::FerroError;
use crate::headless::WorkspaceContext;

use super::execute;
use super::inspect;
use super::protocol::{self, Era, Incoming, RpcError, RpcRequest};
use super::tools::{self, ToolCall};

/// Sequential MCP server bound to one read-only workspace snapshot.
pub(crate) struct McpServer {
    context: WorkspaceContext,
    read_only: bool,
    legacy_version: Option<String>,
}

impl McpServer {
    pub(crate) fn new(context: WorkspaceContext, read_only: bool) -> Self {
        Self {
            context,
            read_only,
            legacy_version: None,
        }
    }

    /// Handle one raw input line. Returns `None` when no response is sent.
    pub(crate) async fn handle_line(&mut self, line: &[u8]) -> Option<Value> {
        let text = match std::str::from_utf8(line) {
            Ok(text) => text,
            Err(_) => {
                return Some(protocol::error_response(
                    Value::Null,
                    &RpcError::parse_error("Message is not valid UTF-8"),
                ));
            }
        };
        if text.trim().is_empty() {
            return None;
        }
        self.handle_text(text).await
    }

    async fn handle_text(&mut self, text: &str) -> Option<Value> {
        match protocol::decode_message(text) {
            Incoming::Notification => None,
            Incoming::Invalid { id, error } => Some(protocol::error_response(id, &error)),
            Incoming::Request(request) => Some(self.handle_request(request).await),
        }
    }

    async fn handle_request(&mut self, request: RpcRequest) -> Value {
        let id = request.id.clone();
        match self.process_request(request).await {
            Ok(result) => protocol::result_response(id, result),
            Err(error) => protocol::error_response(id, &error),
        }
    }

    async fn process_request(&mut self, request: RpcRequest) -> Result<Value, RpcError> {
        let params = match request.params.as_ref() {
            None => None,
            Some(Value::Object(map)) => Some(map),
            Some(_) => return Err(RpcError::invalid_params("params must be an object")),
        };
        if protocol::is_modern_request(params) {
            protocol::validate_modern_metadata(params)?;
            return self.handle_modern(&request.method, params).await;
        }
        self.handle_legacy(&request.method, params).await
    }

    async fn handle_modern(
        &mut self,
        method: &str,
        params: Option<&Map<String, Value>>,
    ) -> Result<Value, RpcError> {
        match method {
            "server/discover" => {
                let params =
                    params.ok_or_else(|| RpcError::invalid_params("params._meta is required"))?;
                reject_unexpected_params(params, &["_meta"])?;
                Ok(protocol::discover_result())
            }
            "ping" => {
                if let Some(params) = params {
                    reject_unexpected_params(params, &["_meta"])?;
                }
                Ok(protocol::complete_result(Era::Modern, Map::new()))
            }
            "tools/list" => self.list_tools(Era::Modern, params),
            "tools/call" => {
                let params =
                    params.ok_or_else(|| RpcError::invalid_params("params._meta is required"))?;
                self.call_tool(Era::Modern, params).await
            }
            _ => Err(RpcError::method_not_found(method)),
        }
    }

    async fn handle_legacy(
        &mut self,
        method: &str,
        params: Option<&Map<String, Value>>,
    ) -> Result<Value, RpcError> {
        if method == "initialize" {
            let protocol_version = params
                .and_then(|params| params.get("protocolVersion"))
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    RpcError::invalid_params("initialize requires a string protocolVersion")
                })?;
            let negotiated = protocol::negotiate_legacy_version(protocol_version).to_owned();
            self.legacy_version = Some(negotiated.clone());
            return Ok(protocol::legacy_initialize_result(&negotiated));
        }
        if method == "ping" {
            return Ok(json!({}));
        }
        if self.legacy_version.is_none() {
            return Err(RpcError::server_not_initialized());
        }
        match method {
            "tools/list" => self.list_tools(Era::Legacy, params),
            "tools/call" => {
                let params =
                    params.ok_or_else(|| RpcError::invalid_params("tools/call requires params"))?;
                self.call_tool(Era::Legacy, params).await
            }
            _ => Err(RpcError::method_not_found(method)),
        }
    }

    fn list_tools(&self, era: Era, params: Option<&Map<String, Value>>) -> Result<Value, RpcError> {
        if era == Era::Modern && params.is_none() {
            return Err(RpcError::invalid_params("params._meta is required"));
        }
        if let Some(params) = params {
            reject_unexpected_params(params, &["_meta", "cursor"])?;
            if era == Era::Legacy {
                validate_optional_meta(params)?;
            }
            if let Some(cursor) = params.get("cursor")
                && !cursor.is_string()
            {
                return Err(RpcError::invalid_params("cursor must be a string"));
            }
        }
        let definitions = tools::definitions(self.read_only);
        let tools_value = serde_json::to_value(&definitions)
            .map_err(|_| RpcError::internal("Failed to encode tool definitions"))?;
        let mut result = Map::new();
        result.insert("tools".to_owned(), tools_value);
        Ok(protocol::complete_result(era, result))
    }

    async fn call_tool(
        &mut self,
        era: Era,
        params: &Map<String, Value>,
    ) -> Result<Value, RpcError> {
        reject_unexpected_params(params, &["name", "arguments", "_meta"])?;
        validate_optional_meta(params)?;
        let Some(name) = params.get("name").and_then(Value::as_str) else {
            return Err(RpcError::invalid_params(
                "tools/call requires a string name",
            ));
        };
        let call = tools::parse_call(name, params.get("arguments"), self.read_only)?;
        match call {
            ToolCall::WorkspaceTree => match inspect::workspace_tree(&self.context) {
                Ok(payload) => tool_result(era, payload, false),
                Err(error) => tool_error_result(&self.context, era, &error),
            },
            ToolCall::RequestGet { path } => match inspect::request_get(&self.context, &path) {
                Ok(payload) => tool_result(era, payload, false),
                Err(error) => tool_error_result(&self.context, era, &error),
            },
            ToolCall::EnvironmentsList => match inspect::environments_list(&self.context) {
                Ok(payload) => tool_result(era, payload, false),
                Err(error) => tool_error_result(&self.context, era, &error),
            },
            ToolCall::RequestRun(arguments) => {
                match execute::run_request(&self.context, &arguments).await {
                    Ok(report) => {
                        let is_error = !report.ok;
                        let payload = serde_json::to_value(&report)
                            .map_err(|_| RpcError::internal("Failed to encode the run report"))?;
                        tool_result(era, payload, is_error)
                    }
                    Err(error) => tool_error_result(&self.context, era, &error),
                }
            }
        }
    }
}

fn reject_unexpected_params(params: &Map<String, Value>, allowed: &[&str]) -> Result<(), RpcError> {
    for key in params.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(RpcError::invalid_params(format!(
                "Unexpected parameter: {key}"
            )));
        }
    }
    Ok(())
}

fn validate_optional_meta(params: &Map<String, Value>) -> Result<(), RpcError> {
    if let Some(meta) = params.get("_meta")
        && !meta.is_object()
    {
        return Err(RpcError::invalid_params("_meta must be an object"));
    }
    Ok(())
}

fn tool_result(era: Era, structured: Value, is_error: bool) -> Result<Value, RpcError> {
    let text = serde_json::to_string(&structured)
        .map_err(|_| RpcError::internal("Failed to serialize a tool result"))?;
    let mut result = Map::new();
    result.insert(
        "content".to_owned(),
        json!([{ "type": "text", "text": text }]),
    );
    result.insert("structuredContent".to_owned(), structured);
    result.insert("isError".to_owned(), Value::Bool(is_error));
    Ok(protocol::complete_result(era, result))
}

fn tool_error_result(
    context: &WorkspaceContext,
    era: Era,
    error: &FerroError,
) -> Result<Value, RpcError> {
    let report = inspect::error_report(context, error);
    let structured = serde_json::to_value(&report)
        .map_err(|_| RpcError::internal("Failed to encode a tool error"))?;
    tool_result(era, structured, true)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use serde_json::json;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    use super::*;
    use crate::models::environment::EnvironmentValue;
    use crate::storage::EnvironmentStore;
    use crate::template::MAX_VARIABLE_NAME_CHARS;

    fn create_workspace(name: &str) -> tempfile::TempDir {
        let directory = tempfile::tempdir().expect("workspace");
        let metadata = directory.path().join(".ferroapi");
        fs::create_dir_all(&metadata).expect("metadata dir");
        fs::write(
            metadata.join("workspace.json"),
            serde_json::to_vec(&json!({"version": 1, "name": name})).expect("metadata json"),
        )
        .expect("metadata");
        directory
    }

    fn write_request(root: &Path, relative: &str, body: Value) {
        let path = root.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("parent");
        }
        fs::write(path, serde_json::to_vec(&body).expect("request json")).expect("request");
    }

    fn env_value(key: &str, value: &str, enabled: bool) -> EnvironmentValue {
        EnvironmentValue {
            key: key.to_owned(),
            value: value.to_owned(),
            enabled,
        }
    }

    fn save_environment(
        root: &Path,
        name: &str,
        public: &[EnvironmentValue],
        secrets: &[EnvironmentValue],
    ) {
        let store = EnvironmentStore::new(root).expect("store");
        store.create(name).expect("create env");
        let loaded = store.load(name).expect("load env");
        store
            .save(name, public, secrets, &loaded.hash, None, false)
            .expect("save env");
    }

    fn server(root: &Path, read_only: bool) -> McpServer {
        McpServer::new(WorkspaceContext::open(root).expect("open"), read_only)
    }

    async fn send(server: &mut McpServer, message: Value) -> Value {
        let text = serde_json::to_string(&message).expect("message json");
        server.handle_line(text.as_bytes()).await.expect("response")
    }

    async fn send_text(server: &mut McpServer, text: &str) -> Option<Value> {
        server.handle_line(text.as_bytes()).await
    }

    fn modern_meta() -> Value {
        json!({
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {}
        })
    }

    fn modern_request(id: i64, method: &str, mut params: Value) -> Value {
        params
            .as_object_mut()
            .expect("params object")
            .insert("_meta".to_owned(), modern_meta());
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        })
    }

    fn modern_call(id: i64, name: &str, arguments: Value) -> Value {
        modern_request(
            id,
            "tools/call",
            json!({"name": name, "arguments": arguments}),
        )
    }

    fn legacy_initialize(id: i64, version: &str) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "initialize",
            "params": {
                "protocolVersion": version,
                "capabilities": {},
                "clientInfo": {"name": "test", "version": "1.0"}
            }
        })
    }

    fn legacy_call(id: i64, name: &str, arguments: Value) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments}
        })
    }

    fn assert_schema_is_closed(tool: &Value) {
        let schema = &tool["inputSchema"];
        assert_eq!(schema["type"], "object", "tool: {tool}");
        assert_eq!(schema["additionalProperties"], false, "tool: {tool}");
        assert!(schema.get("$schema").is_none());
        assert!(
            tool["title"]
                .as_str()
                .is_some_and(|title| !title.is_empty())
        );
        assert!(
            tool["description"]
                .as_str()
                .is_some_and(|text| !text.is_empty())
        );
        for key in [
            "readOnlyHint",
            "destructiveHint",
            "idempotentHint",
            "openWorldHint",
        ] {
            assert!(tool["annotations"][key].is_boolean(), "missing {key}");
        }
    }

    #[tokio::test]
    async fn parse_errors_invalid_requests_and_notifications() {
        let workspace = create_workspace("Parse");
        let mut server = server(workspace.path(), false);

        let response = send_text(&mut server, "{ not json").await.expect("error");
        assert_eq!(response["id"], Value::Null);
        assert_eq!(response["error"]["code"], -32700);
        assert_eq!(
            server.handle_line(&[0xff, 0xfe]).await.expect("utf8")["error"]["code"],
            -32700
        );
        assert_eq!(
            server.handle_line(&[0xff, 0xfe]).await.expect("utf8")["id"],
            Value::Null
        );
        assert!(server.handle_line(b"   ").await.is_none());
        assert!(server.handle_line(b"").await.is_none());
        assert!(server.handle_line(b"\r").await.is_none());

        for text in [
            "[]",
            r#"{"jsonrpc":"1.0","id":1,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":1}"#,
            r#"{"jsonrpc":"2.0","id":null,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":1.5,"method":"ping"}"#,
        ] {
            let response = send_text(&mut server, text).await.expect("invalid");
            assert_eq!(response["error"]["code"], -32600, "text: {text}");
        }
        let response = send_text(&mut server, r#"{"jsonrpc":"2.0","id":9}"#)
            .await
            .expect("invalid");
        assert_eq!(response["id"], 9);
        assert_eq!(response["error"]["code"], -32600);

        let response = send_text(
            &mut server,
            r#"{"jsonrpc":"2.0","id":1,"method":"ping","params":[]}"#,
        )
        .await
        .expect("invalid params");
        assert_eq!(response["error"]["code"], -32602);

        for notification in [
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            r#"{"jsonrpc":"2.0","method":"notifications/unknown","params":{}}"#,
            r#"{"jsonrpc":"2.0","method":"tools/list"}"#,
        ] {
            assert!(
                send_text(&mut server, notification).await.is_none(),
                "notification must not get a response: {notification}"
            );
        }
    }

    #[tokio::test]
    async fn legacy_initialize_and_lifecycle() {
        let workspace = create_workspace("Legacy");
        let mut server = server(workspace.path(), false);

        let ping = send(
            &mut server,
            json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
        )
        .await;
        assert_eq!(ping["result"], json!({}));
        assert!(ping["result"].get("resultType").is_none());
        assert!(ping["result"].get("_meta").is_none());

        let pre_init = send(
            &mut server,
            json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
        )
        .await;
        assert_eq!(pre_init["error"]["code"], -32002);
        let pre_init_unknown = send(
            &mut server,
            json!({"jsonrpc": "2.0", "id": 3, "method": "resources/list"}),
        )
        .await;
        assert_eq!(pre_init_unknown["error"]["code"], -32002);

        for (index, version) in protocol::LEGACY_VERSIONS.iter().enumerate() {
            let response = send(&mut server, legacy_initialize(index as i64 + 10, version)).await;
            let result = &response["result"];
            assert_eq!(result["protocolVersion"], *version);
            assert_eq!(result["capabilities"], json!({"tools": {}}));
            assert_eq!(result["serverInfo"]["name"], "ferro");
            assert_eq!(result["serverInfo"]["version"], protocol::SERVER_VERSION);
            assert!(result["instructions"].as_str().is_some());
            assert!(result.get("resultType").is_none());
            assert!(result.get("_meta").is_none());
        }
        let fallback = send(&mut server, legacy_initialize(20, "2024-01-01")).await;
        assert_eq!(fallback["result"]["protocolVersion"], "2025-11-25");
        let fallback_modern = send(&mut server, legacy_initialize(21, "2026-07-28")).await;
        assert_eq!(fallback_modern["result"]["protocolVersion"], "2025-11-25");

        let unknown = send(
            &mut server,
            json!({"jsonrpc": "2.0", "id": 30, "method": "prompts/list"}),
        )
        .await;
        assert_eq!(unknown["error"]["code"], -32601);

        let missing_version = send(
            &mut server,
            json!({"jsonrpc": "2.0", "id": 31, "method": "initialize", "params": {}}),
        )
        .await;
        assert_eq!(missing_version["error"]["code"], -32602);
        let bad_version = send(
            &mut server,
            json!({"jsonrpc": "2.0", "id": 32, "method": "initialize", "params": {"protocolVersion": 2025}}),
        )
        .await;
        assert_eq!(bad_version["error"]["code"], -32602);

        let initialized = send_text(
            &mut server,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
        )
        .await;
        assert!(initialized.is_none());

        let ping_after = send(
            &mut server,
            json!({"jsonrpc": "2.0", "id": 33, "method": "ping", "params": {}}),
        )
        .await;
        assert_eq!(ping_after["result"], json!({}));
    }

    #[tokio::test]
    async fn legacy_tools_list_and_call_shape() {
        let workspace = create_workspace("Tools");
        let mut server = server(workspace.path(), false);
        let _ = send(&mut server, legacy_initialize(1, "2025-11-25")).await;

        let list = send(
            &mut server,
            json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}),
        )
        .await;
        let result = &list["result"];
        assert!(result.get("resultType").is_none());
        assert!(result.get("_meta").is_none());
        let tools = result["tools"].as_array().expect("tools");
        let names: Vec<&str> = tools
            .iter()
            .map(|tool| tool["name"].as_str().expect("name"))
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
        let read_tool = &tools[0];
        assert_eq!(
            read_tool["annotations"],
            json!({
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            })
        );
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
        assert_eq!(run_tool["inputSchema"]["required"], json!(["path"]));
        assert_eq!(run_tool["inputSchema"]["additionalProperties"], false);

        let repeat = send(
            &mut server,
            json!({"jsonrpc": "2.0", "id": 3, "method": "tools/list"}),
        )
        .await;
        assert_eq!(repeat["result"], list["result"]);

        let call = send(&mut server, legacy_call(4, "workspace_tree", json!({}))).await;
        let result = &call["result"];
        assert!(result.get("resultType").is_none());
        assert!(result.get("_meta").is_none());
        assert_eq!(result["isError"], false);
        assert_eq!(result["content"][0]["type"], "text");
        let text = result["content"][0]["text"].as_str().expect("text");
        let parsed: Value = serde_json::from_str(text).expect("text json");
        assert_eq!(parsed, result["structuredContent"]);
        assert_eq!(parsed["workspace"], "Tools");
        assert_eq!(parsed["requestCount"], 0);
        assert_eq!(parsed["truncated"], false);

        let missing_args = send(
            &mut server,
            json!({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "request_get"}}),
        )
        .await;
        assert_eq!(missing_args["error"]["code"], -32602);

        let unknown = send(&mut server, legacy_call(6, "does_not_exist", json!({}))).await;
        assert_eq!(unknown["error"]["code"], -32602);
        assert!(
            unknown["error"]["message"]
                .as_str()
                .is_some_and(|message| message.contains("Unknown tool: does_not_exist"))
        );

        let extra_param = send(
            &mut server,
            json!({"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "workspace_tree", "extra": true}}),
        )
        .await;
        assert_eq!(extra_param["error"]["code"], -32602);

        let extra_argument = send(
            &mut server,
            legacy_call(8, "workspace_tree", json!({"extra": true})),
        )
        .await;
        assert_eq!(extra_argument["error"]["code"], -32602);

        let extra_list_param = send(
            &mut server,
            json!({"jsonrpc": "2.0", "id": 9, "method": "tools/list", "params": {"unknown": 1}}),
        )
        .await;
        assert_eq!(extra_list_param["error"]["code"], -32602);

        let list_with_cursor = send(
            &mut server,
            json!({"jsonrpc": "2.0", "id": 10, "method": "tools/list", "params": {"cursor": "abc"}}),
        )
        .await;
        assert_eq!(
            list_with_cursor["result"]["tools"]
                .as_array()
                .expect("tools")
                .len(),
            4
        );
    }

    #[tokio::test]
    async fn modern_metadata_validation_discover_and_statelessness() {
        let workspace = create_workspace("Modern");
        let mut server = server(workspace.path(), false);

        let missing_caps = send(
            &mut server,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/list",
                "params": {"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}}
            }),
        )
        .await;
        assert_eq!(missing_caps["error"]["code"], -32602);

        let bad_caps = send(
            &mut server,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/list",
                "params": {"_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": []
                }}
            }),
        )
        .await;
        assert_eq!(bad_caps["error"]["code"], -32602);

        let bad_version_type = send(
            &mut server,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/list",
                "params": {"_meta": {
                    "io.modelcontextprotocol/protocolVersion": 20260728,
                    "io.modelcontextprotocol/clientCapabilities": {}
                }}
            }),
        )
        .await;
        assert_eq!(bad_version_type["error"]["code"], -32602);

        let unsupported = send(
            &mut server,
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "server/discover",
                "params": {"_meta": {
                    "io.modelcontextprotocol/protocolVersion": "1900-01-01",
                    "io.modelcontextprotocol/clientCapabilities": {}
                }}
            }),
        )
        .await;
        assert_eq!(unsupported["error"]["code"], -32022);
        assert_eq!(
            unsupported["error"]["message"],
            "Unsupported protocol version"
        );
        assert_eq!(
            unsupported["error"]["data"],
            json!({"supported": ["2026-07-28"], "requested": "1900-01-01"})
        );

        let discover = send(&mut server, modern_request(5, "server/discover", json!({}))).await;
        let result = &discover["result"];
        assert_eq!(result["resultType"], "complete");
        assert_eq!(result["supportedVersions"], json!(["2026-07-28"]));
        assert_eq!(result["capabilities"], json!({"tools": {}}));
        assert_eq!(
            result["_meta"]["io.modelcontextprotocol/serverInfo"],
            json!({"name": "ferro", "version": protocol::SERVER_VERSION})
        );
        assert!(result.get("resources").is_none());
        assert!(result.get("prompts").is_none());

        let discover_extra = send(
            &mut server,
            modern_request(6, "server/discover", json!({"extra": true})),
        )
        .await;
        assert_eq!(discover_extra["error"]["code"], -32602);

        assert!(!server.legacy_version.is_some());
        let still_pre_init = send(
            &mut server,
            json!({"jsonrpc": "2.0", "id": 7, "method": "tools/list"}),
        )
        .await;
        assert_eq!(still_pre_init["error"]["code"], -32002);

        let modern_list = send(&mut server, modern_request(8, "tools/list", json!({}))).await;
        let result = &modern_list["result"];
        assert_eq!(result["resultType"], "complete");
        assert_eq!(
            result["_meta"],
            json!({"io.modelcontextprotocol/serverInfo": {"name": "ferro", "version": protocol::SERVER_VERSION}})
        );
        assert_eq!(result["tools"].as_array().expect("tools").len(), 4);
        assert!(!server.legacy_version.is_some());

        let modern_call_response =
            send(&mut server, modern_call(9, "workspace_tree", json!({}))).await;
        let result = &modern_call_response["result"];
        assert_eq!(result["resultType"], "complete");
        assert_eq!(result["isError"], false);
        assert_eq!(
            result["_meta"],
            json!({"io.modelcontextprotocol/serverInfo": {"name": "ferro", "version": protocol::SERVER_VERSION}})
        );
        let text = result["content"][0]["text"].as_str().expect("text");
        let parsed: Value = serde_json::from_str(text).expect("json");
        assert_eq!(parsed, result["structuredContent"]);

        let modern_ping = send(&mut server, modern_request(10, "ping", json!({}))).await;
        assert_eq!(modern_ping["result"]["resultType"], "complete");
        assert_eq!(
            modern_ping["result"]["_meta"]["io.modelcontextprotocol/serverInfo"]["name"],
            "ferro"
        );

        let unknown = send(&mut server, modern_request(11, "resources/list", json!({}))).await;
        assert_eq!(unknown["error"]["code"], -32601);

        let _ = send(&mut server, legacy_initialize(12, "2025-06-18")).await;
        let modern_after_legacy =
            send(&mut server, modern_request(13, "tools/list", json!({}))).await;
        assert_eq!(modern_after_legacy["result"]["resultType"], "complete");
        assert_eq!(
            modern_after_legacy["result"]["tools"]
                .as_array()
                .expect("tools")
                .len(),
            4
        );
    }

    #[tokio::test]
    async fn read_only_hides_and_rejects_request_run() {
        let workspace = create_workspace("Read Only");
        write_request(
            workspace.path(),
            "req.ferro.json",
            json!({"version": 1, "method": "GET", "url": "https://example.test"}),
        );
        let mut server = server(workspace.path(), true);
        let _ = send(&mut server, legacy_initialize(1, "2025-11-25")).await;

        let list = send(
            &mut server,
            json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
        )
        .await;
        let names: Vec<&str> = list["result"]["tools"]
            .as_array()
            .expect("tools")
            .iter()
            .map(|tool| tool["name"].as_str().expect("name"))
            .collect();
        assert_eq!(
            names,
            vec!["workspace_tree", "request_get", "environments_list"]
        );

        let run = send(
            &mut server,
            legacy_call(3, "request_run", json!({"path": "req.ferro.json"})),
        )
        .await;
        assert!(run.get("result").is_none());
        assert_eq!(run["error"]["code"], -32602);
        assert!(
            run["error"]["message"]
                .as_str()
                .is_some_and(|message| message.contains("Unknown tool: request_run"))
        );

        let modern_run = send(
            &mut server,
            modern_call(4, "request_run", json!({"path": "req.ferro.json"})),
        )
        .await;
        assert_eq!(modern_run["error"]["code"], -32602);

        let get = send(
            &mut server,
            modern_call(5, "request_get", json!({"path": "req.ferro.json"})),
        )
        .await;
        assert_eq!(get["result"]["isError"], false);
        assert_eq!(get["result"]["structuredContent"]["path"], "req.ferro.json");
    }

    #[tokio::test]
    async fn inspection_tool_errors_are_results_and_paths_stay_workspace_relative() {
        let workspace = create_workspace("Inspect");
        let root = workspace.path();
        fs::create_dir_all(root.join("folder")).expect("folder");
        fs::write(root.join("notes.txt"), b"notes").expect("notes");
        write_request(
            root,
            "requests/a.ferro.json",
            json!({"version": 1, "method": "GET", "url": "{{baseUrl}}/a"}),
        );
        let mut server = server(root, false);
        let _ = send(&mut server, legacy_initialize(1, "2025-11-25")).await;

        for (path, expected_code) in [
            ("../escape.ferro.json", "PATH_NOT_ALLOWED"),
            ("folder", "PATH_NOT_ALLOWED"),
            ("notes.txt", "PATH_NOT_ALLOWED"),
            ("missing.ferro.json", "NOT_FOUND"),
        ] {
            let response = send(
                &mut server,
                legacy_call(2, "request_get", json!({"path": path})),
            )
            .await;
            assert!(
                response.get("error").is_none(),
                "must be a tool result: {path}"
            );
            let result = &response["result"];
            assert_eq!(result["isError"], true, "path: {path}");
            let structured = &result["structuredContent"];
            assert_eq!(structured["schemaVersion"], 1);
            assert_eq!(structured["ok"], false);
            assert_eq!(structured["error"]["code"], expected_code, "path: {path}");
            let text = result["content"][0]["text"].as_str().expect("text");
            let parsed: Value = serde_json::from_str(text).expect("json");
            assert_eq!(&parsed, structured);
        }

        let absolute = root.join("requests/a.ferro.json");
        let absolute = absolute.to_string_lossy().into_owned();
        let response = send(
            &mut server,
            legacy_call(3, "request_get", json!({"path": absolute})),
        )
        .await;
        let result = &response["result"];
        assert_eq!(result["isError"], true);
        assert_eq!(
            result["structuredContent"]["error"]["code"],
            "PATH_NOT_ALLOWED"
        );
        let encoded = serde_json::to_string(&response).expect("string");
        assert!(
            !encoded.contains(&crate::storage::display_path(root)),
            "response must not expose the absolute workspace root"
        );
        assert!(!encoded.contains(&absolute));

        let wrong_type = send(
            &mut server,
            legacy_call(4, "request_get", json!({"path": 5})),
        )
        .await;
        assert_eq!(wrong_type["error"]["code"], -32602);
        let missing_path = send(&mut server, legacy_call(5, "request_get", json!({}))).await;
        assert_eq!(missing_path["error"]["code"], -32602);
        let extra = send(
            &mut server,
            legacy_call(
                6,
                "request_get",
                json!({"path": "requests/a.ferro.json", "x": 1}),
            ),
        )
        .await;
        assert_eq!(extra["error"]["code"], -32602);

        let tree = send(&mut server, legacy_call(7, "workspace_tree", json!({}))).await;
        let encoded = serde_json::to_string(&tree).expect("string");
        assert!(!encoded.contains(&crate::storage::display_path(root)));
        assert_eq!(tree["result"]["structuredContent"]["requestCount"], 1);
        assert_eq!(
            tree["result"]["structuredContent"]["nodes"][0]["path"],
            "requests"
        );
    }

    #[tokio::test]
    async fn request_run_returns_structured_reports_for_success_and_http_errors() {
        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/ok"))
            .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
            .mount(&mock_server)
            .await;
        Mock::given(method("GET"))
            .and(path("/fail"))
            .respond_with(ResponseTemplate::new(500).set_body_string("boom"))
            .mount(&mock_server)
            .await;
        Mock::given(method("GET"))
            .and(path("/echo"))
            .respond_with(ResponseTemplate::new(200).set_body_string("secret-token"))
            .mount(&mock_server)
            .await;

        let workspace = create_workspace("Run Demo");
        let root = workspace.path();
        // Track the default environment to verify the tracked default path too.
        let metadata_path = root.join(".ferroapi/workspace.json");
        let mut metadata: Value =
            serde_json::from_slice(&fs::read(&metadata_path).expect("read")).expect("parse");
        metadata["defaultEnvironment"] = json!("dev");
        fs::write(&metadata_path, serde_json::to_vec(&metadata).expect("json")).expect("write");
        save_environment(
            root,
            "dev",
            &[env_value("baseUrl", &mock_server.uri(), true)],
            &[env_value("token", "secret-token", true)],
        );
        write_request(
            root,
            "ok.ferro.json",
            json!({"version": 1, "method": "GET", "url": "{{baseUrl}}/ok"}),
        );
        write_request(
            root,
            "fail.ferro.json",
            json!({"version": 1, "method": "GET", "url": "{{baseUrl}}/fail"}),
        );
        write_request(
            root,
            "secret.ferro.json",
            json!({
                "version": 1,
                "method": "GET",
                "url": "{{baseUrl}}/echo?key={{token}}",
                "auth": {"type": "bearer", "token": "{{token}}"}
            }),
        );
        let mut server = server(root, false);

        let ok_response = send(
            &mut server,
            modern_call(
                1,
                "request_run",
                json!({"path": "ok.ferro.json", "environment": "dev"}),
            ),
        )
        .await;
        let result = &ok_response["result"];
        assert_eq!(result["resultType"], "complete");
        assert_eq!(result["isError"], false);
        let report = &result["structuredContent"];
        assert_eq!(report["schemaVersion"], 1);
        assert_eq!(report["ok"], true);
        assert_eq!(report["workspace"], "Run Demo");
        assert_eq!(report["environment"], "dev");
        assert_eq!(
            report["summary"],
            json!({"total": 1, "succeeded": 1, "failed": 0})
        );
        assert_eq!(report["results"][0]["path"], "ok.ferro.json");
        assert_eq!(report["results"][0]["ok"], true);
        assert_eq!(report["results"][0]["response"]["status"], 200);
        assert_eq!(report["results"][0]["response"]["body"]["preview"], "ok");
        let text = result["content"][0]["text"].as_str().expect("text");
        assert_eq!(serde_json::from_str::<Value>(text).expect("json"), *report);

        let default_env_response = send(
            &mut server,
            modern_call(2, "request_run", json!({"path": "ok.ferro.json"})),
        )
        .await;
        assert_eq!(default_env_response["result"]["isError"], false);
        assert_eq!(
            default_env_response["result"]["structuredContent"]["environment"],
            "dev"
        );
        let null_env_response = send(
            &mut server,
            modern_call(
                3,
                "request_run",
                json!({"path": "ok.ferro.json", "environment": null}),
            ),
        )
        .await;
        assert_eq!(null_env_response["result"]["isError"], false);
        assert_eq!(
            null_env_response["result"]["structuredContent"]["environment"],
            "dev"
        );

        let fail_response = send(
            &mut server,
            modern_call(4, "request_run", json!({"path": "fail.ferro.json"})),
        )
        .await;
        let result = &fail_response["result"];
        assert_eq!(result["resultType"], "complete");
        assert_eq!(result["isError"], true);
        let report = &result["structuredContent"];
        assert_eq!(report["ok"], false);
        assert_eq!(
            report["summary"],
            json!({"total": 1, "succeeded": 0, "failed": 1})
        );
        assert_eq!(report["results"][0]["ok"], false);
        assert_eq!(report["results"][0]["response"]["status"], 500);
        assert_eq!(report["results"][0]["response"]["body"]["preview"], "boom");
        let text = result["content"][0]["text"].as_str().expect("text");
        assert_eq!(serde_json::from_str::<Value>(text).expect("json"), *report);

        let secret_response = send(
            &mut server,
            modern_call(5, "request_run", json!({"path": "secret.ferro.json"})),
        )
        .await;
        let result = &secret_response["result"];
        assert_eq!(result["isError"], false);
        assert_eq!(
            result["structuredContent"]["results"][0]["response"]["redacted"],
            true
        );
        assert_eq!(
            result["structuredContent"]["results"][0]["response"]["body"]["preview"],
            "[REDACTED]"
        );
        let encoded = serde_json::to_string(&secret_response).expect("string");
        assert!(!encoded.contains("secret-token"));
    }

    #[tokio::test]
    async fn request_run_validates_paths_variables_and_environments() {
        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/never"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&mock_server)
            .await;

        let workspace = create_workspace("Validation");
        let root = workspace.path();
        fs::create_dir_all(root.join("folder")).expect("folder");
        fs::write(root.join("notes.txt"), b"notes").expect("notes");
        save_environment(
            root,
            "dev",
            &[env_value("baseUrl", &mock_server.uri(), true)],
            &[],
        );
        write_request(
            root,
            "req.ferro.json",
            json!({"version": 1, "method": "GET", "url": "{{baseUrl}}/never"}),
        );
        let mut server = server(root, false);
        let _ = send(&mut server, legacy_initialize(1, "2025-11-25")).await;

        let absolute = root.join("req.ferro.json");
        let absolute = absolute.to_string_lossy().into_owned();
        for (path, expected_code) in [
            ("../escape.ferro.json", "PATH_NOT_ALLOWED"),
            (absolute.as_str(), "PATH_NOT_ALLOWED"),
            ("folder", "PATH_NOT_ALLOWED"),
            ("notes.txt", "PATH_NOT_ALLOWED"),
            ("missing.ferro.json", "NOT_FOUND"),
        ] {
            let response = send(
                &mut server,
                legacy_call(
                    2,
                    "request_run",
                    json!({"path": path, "environment": "dev"}),
                ),
            )
            .await;
            assert!(
                response.get("error").is_none(),
                "must be a tool error: {path}"
            );
            let result = &response["result"];
            assert_eq!(result["isError"], true, "path: {path}");
            assert_eq!(result["structuredContent"]["schemaVersion"], 1);
            assert_eq!(result["structuredContent"]["ok"], false);
            assert_eq!(
                result["structuredContent"]["error"]["code"], expected_code,
                "path: {path}"
            );
        }

        let missing_environment = send(
            &mut server,
            legacy_call(
                3,
                "request_run",
                json!({"path": "req.ferro.json", "environment": "missing"}),
            ),
        )
        .await;
        assert_eq!(missing_environment["result"]["isError"], true);
        assert_eq!(
            missing_environment["result"]["structuredContent"]["error"]["code"],
            "NOT_FOUND"
        );

        let invalid_name = send(
            &mut server,
            legacy_call(
                4,
                "request_run",
                json!({"path": "req.ferro.json", "environment": "dev", "variables": {"1bad": "x"}}),
            ),
        )
        .await;
        assert_eq!(invalid_name["result"]["isError"], true);
        let error = &invalid_name["result"]["structuredContent"]["error"];
        assert_eq!(error["code"], "INVALID_INPUT");
        assert!(
            error["message"]
                .as_str()
                .is_some_and(|message| message.contains("template variable grammar"))
        );

        let long_name = "x".repeat(MAX_VARIABLE_NAME_CHARS + 1);
        let name_too_long = send(
            &mut server,
            legacy_call(
                5,
                "request_run",
                json!({"path": "req.ferro.json", "environment": "dev", "variables": {long_name: "x"}}),
            ),
        )
        .await;
        assert_eq!(name_too_long["result"]["isError"], true);
        assert_eq!(
            name_too_long["result"]["structuredContent"]["error"]["code"],
            "INVALID_INPUT"
        );

        let mut variables = serde_json::Map::new();
        for index in 0..=64 {
            variables.insert(format!("v{index}"), Value::String("x".to_owned()));
        }
        let too_many = send(
            &mut server,
            legacy_call(
                6,
                "request_run",
                json!({"path": "req.ferro.json", "environment": "dev", "variables": variables}),
            ),
        )
        .await;
        assert_eq!(too_many["result"]["isError"], true);
        assert_eq!(
            too_many["result"]["structuredContent"]["error"]["code"],
            "INVALID_INPUT"
        );
        assert!(
            too_many["result"]["structuredContent"]["error"]["message"]
                .as_str()
                .is_some_and(|message| message.contains("64"))
        );

        let oversized_value = "y".repeat(64 * 1024 + 1);
        let oversize = send(
            &mut server,
            legacy_call(
                7,
                "request_run",
                json!({"path": "req.ferro.json", "environment": "dev", "variables": {"token": oversized_value}}),
            ),
        )
        .await;
        let result = &oversize["result"];
        assert_eq!(result["isError"], true);
        let error = &result["structuredContent"]["error"];
        assert_eq!(error["code"], "INVALID_INPUT");
        assert!(
            error["message"]
                .as_str()
                .is_some_and(|message| message.contains("65536"))
        );
        assert!(
            !serde_json::to_string(&oversize)
                .expect("string")
                .contains("yyyy")
        );

        let received = mock_server.received_requests().await.expect("requests");
        assert!(
            received.is_empty(),
            "invalid calls must not reach the network"
        );

        for (id, arguments) in [
            (8, json!({"path": "req.ferro.json", "environment": 5})),
            (9, json!({"path": "req.ferro.json", "variables": []})),
            (10, json!({"path": "req.ferro.json", "variables": {"a": 1}})),
            (
                11,
                json!({"path": "req.ferro.json", "url": "https://evil.test"}),
            ),
            (12, json!({})),
            (13, json!({"path": 5})),
        ] {
            let response = send(&mut server, legacy_call(id, "request_run", arguments)).await;
            assert_eq!(response["error"]["code"], -32602, "id: {id}");
            assert!(response.get("result").is_none());
        }
    }

    #[tokio::test]
    async fn request_run_applies_preview_limit_and_variable_overrides() {
        let mock_server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/large"))
            .respond_with(ResponseTemplate::new(200).set_body_string("x".repeat(40 * 1024)))
            .mount(&mock_server)
            .await;
        Mock::given(method("GET"))
            .and(path("/override/abc"))
            .respond_with(ResponseTemplate::new(200).set_body_string("overridden"))
            .mount(&mock_server)
            .await;

        let workspace = create_workspace("Limits");
        let root = workspace.path();
        save_environment(
            root,
            "dev",
            &[env_value("baseUrl", &mock_server.uri(), true)],
            &[],
        );
        write_request(
            root,
            "large.ferro.json",
            json!({"version": 1, "method": "GET", "url": "{{baseUrl}}/large"}),
        );
        write_request(
            root,
            "override.ferro.json",
            json!({"version": 1, "method": "GET", "url": "{{baseUrl}}/override/{{name}}"}),
        );
        let mut server = server(root, false);

        let large = send(
            &mut server,
            modern_call(
                1,
                "request_run",
                json!({"path": "large.ferro.json", "environment": "dev"}),
            ),
        )
        .await;
        let result = &large["result"];
        assert_eq!(result["isError"], false);
        let body = &result["structuredContent"]["results"][0]["response"]["body"];
        assert_eq!(body["previewTruncated"], true);
        let preview = body["preview"].as_str().expect("preview");
        assert_eq!(preview.len(), 32 * 1024);
        assert_eq!(body["totalBytes"], 40 * 1024);

        let override_response = send(
            &mut server,
            modern_call(
                2,
                "request_run",
                json!({
                    "path": "override.ferro.json",
                    "environment": "dev",
                    "variables": {"name": "abc"}
                }),
            ),
        )
        .await;
        let result = &override_response["result"];
        assert_eq!(result["isError"], false);
        assert_eq!(
            result["structuredContent"]["results"][0]["response"]["body"]["preview"],
            "overridden"
        );
        let received = mock_server.received_requests().await.expect("requests");
        assert!(
            received
                .iter()
                .any(|request| request.url.path() == "/override/abc")
        );

        let missing_variable = send(
            &mut server,
            modern_call(
                3,
                "request_run",
                json!({"path": "override.ferro.json", "environment": "dev"}),
            ),
        )
        .await;
        let result = &missing_variable["result"];
        assert_eq!(result["isError"], true);
        assert_eq!(
            result["structuredContent"]["results"][0]["error"]["message"],
            "Missing environment variables"
        );
    }
}
