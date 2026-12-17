//! MCP tool definitions, schemas and call argument validation.

use serde::Serialize;
use serde_json::{Map, Value, json};

use super::protocol::RpcError;

pub(crate) const WORKSPACE_TREE: &str = "workspace_tree";
pub(crate) const REQUEST_GET: &str = "request_get";
pub(crate) const ENVIRONMENTS_LIST: &str = "environments_list";
pub(crate) const REQUEST_RUN: &str = "request_run";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolAnnotations {
    pub read_only_hint: bool,
    pub destructive_hint: bool,
    pub idempotent_hint: bool,
    pub open_world_hint: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolDefinition {
    pub name: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    pub input_schema: Value,
    pub annotations: ToolAnnotations,
}

/// Tool definitions in deterministic order, filtered for read-only mode.
pub(crate) fn definitions(read_only: bool) -> Vec<ToolDefinition> {
    let read_only_annotations = ToolAnnotations {
        read_only_hint: true,
        destructive_hint: false,
        idempotent_hint: true,
        open_world_hint: false,
    };
    let mut tools = vec![
        ToolDefinition {
            name: WORKSPACE_TREE,
            title: "Workspace Tree",
            description: "List folders and request files in the workspace as a workspace-relative tree. Read-only.",
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            annotations: read_only_annotations.clone(),
        },
        ToolDefinition {
            name: REQUEST_GET,
            title: "Get Request",
            description: "Inspect one workspace request file in a sanitized form. Auth values, header values, body content and environment values are never returned.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Workspace-relative path to a .ferro.json request file"
                    }
                },
                "required": ["path"],
                "additionalProperties": false
            }),
            annotations: read_only_annotations.clone(),
        },
        ToolDefinition {
            name: ENVIRONMENTS_LIST,
            title: "List Environments",
            description: "List workspace environments with value counts and the tracked default environment. Environment values and secrets are never returned.",
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            annotations: read_only_annotations.clone(),
        },
    ];
    if !read_only {
        tools.push(ToolDefinition {
            name: REQUEST_RUN,
            title: "Run Request",
            description: "Run one workspace request file against its configured endpoint. Requests can perform external side effects and change remote state; host approval is expected before calling this tool. Arguments cannot define ad-hoc URLs or raw requests.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Workspace-relative path to a .ferro.json request file"
                    },
                    "environment": {
                        "type": ["string", "null"],
                        "description": "Environment name, or null/omitted to use the tracked default environment"
                    },
                    "variables": {
                        "type": "object",
                        "description": "Up to 64 variable overrides applied after environment values; each value is at most 64 KiB",
                        "maxProperties": 64,
                        "additionalProperties": { "type": "string" }
                    }
                },
                "required": ["path"],
                "additionalProperties": false
            }),
            annotations: ToolAnnotations {
                read_only_hint: false,
                destructive_hint: true,
                idempotent_hint: false,
                open_world_hint: true,
            },
        });
    }
    tools
}

/// Validated `request_run` arguments. Semantic variable checks happen at execution time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RunArguments {
    pub path: String,
    pub environment: Option<String>,
    pub variables: Vec<(String, String)>,
}

/// A parsed tool call ready for dispatch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ToolCall {
    WorkspaceTree,
    RequestGet { path: String },
    EnvironmentsList,
    RequestRun(RunArguments),
}

/// Validate the tool name and argument shape. Shape problems are protocol errors.
pub(crate) fn parse_call(
    name: &str,
    arguments: Option<&Value>,
    read_only: bool,
) -> Result<ToolCall, RpcError> {
    match name {
        WORKSPACE_TREE => {
            let map = arguments_object(name, arguments)?;
            reject_extra(name, map, &[])?;
            Ok(ToolCall::WorkspaceTree)
        }
        REQUEST_GET => {
            let map = arguments_object(name, arguments)?;
            reject_extra(name, map, &["path"])?;
            let path = required_string(map, name, "path")?.to_owned();
            Ok(ToolCall::RequestGet { path })
        }
        ENVIRONMENTS_LIST => {
            let map = arguments_object(name, arguments)?;
            reject_extra(name, map, &[])?;
            Ok(ToolCall::EnvironmentsList)
        }
        REQUEST_RUN if !read_only => {
            let map = arguments_object(name, arguments)?;
            reject_extra(name, map, &["path", "environment", "variables"])?;
            let path = required_string(map, name, "path")?.to_owned();
            let environment = match map.and_then(|map| map.get("environment")) {
                None | Some(Value::Null) => None,
                Some(Value::String(value)) => Some(value.clone()),
                Some(_) => {
                    return Err(RpcError::invalid_params(format!(
                        "Argument 'environment' for {name} must be a string or null"
                    )));
                }
            };
            let variables = match map.and_then(|map| map.get("variables")) {
                None => Vec::new(),
                Some(Value::Object(entries)) => {
                    let mut pairs = Vec::with_capacity(entries.len());
                    for (key, value) in entries {
                        let Some(value) = value.as_str() else {
                            return Err(RpcError::invalid_params(format!(
                                "Argument 'variables' for {name} must map strings to strings"
                            )));
                        };
                        pairs.push((key.clone(), value.to_owned()));
                    }
                    pairs
                }
                Some(_) => {
                    return Err(RpcError::invalid_params(format!(
                        "Argument 'variables' for {name} must be an object"
                    )));
                }
            };
            Ok(ToolCall::RequestRun(RunArguments {
                path,
                environment,
                variables,
            }))
        }
        _ => Err(RpcError::invalid_params(format!("Unknown tool: {name}"))),
    }
}

fn arguments_object<'a>(
    name: &str,
    arguments: Option<&'a Value>,
) -> Result<Option<&'a Map<String, Value>>, RpcError> {
    match arguments {
        None => Ok(None),
        Some(Value::Object(map)) => Ok(Some(map)),
        Some(_) => Err(RpcError::invalid_params(format!(
            "Arguments for {name} must be an object"
        ))),
    }
}

fn reject_extra(
    name: &str,
    map: Option<&Map<String, Value>>,
    allowed: &[&str],
) -> Result<(), RpcError> {
    if let Some(map) = map {
        for key in map.keys() {
            if !allowed.contains(&key.as_str()) {
                return Err(RpcError::invalid_params(format!(
                    "Unexpected argument '{key}' for {name}"
                )));
            }
        }
    }
    Ok(())
}

fn required_string<'a>(
    map: Option<&'a Map<String, Value>>,
    name: &str,
    key: &str,
) -> Result<&'a str, RpcError> {
    match map.and_then(|map| map.get(key)) {
        None => Err(RpcError::invalid_params(format!(
            "Missing required argument '{key}' for {name}"
        ))),
        Some(Value::String(value)) => Ok(value),
        Some(_) => Err(RpcError::invalid_params(format!(
            "Argument '{key}' for {name} must be a string"
        ))),
    }
}
