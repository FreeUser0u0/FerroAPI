//! Sanitized read-only inspection views for MCP tools.

use std::fs;
use std::path::Path;

use serde::Serialize;
use serde_json::Value;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::headless::{ErrorReport, REPORT_SCHEMA_VERSION, WorkspaceContext};
use crate::models::environment::EnvironmentSummary;
use crate::models::request::{
    ApiKeyLocation, AuthConfig, HttpMethod, KeyValuePair, MultipartFieldKind, RequestBody,
    RequestFile, RequestTransport,
};
use crate::models::workspace::TreeNode;
use crate::storage::{display_path, io_error, is_request_file_name, path_not_allowed};

/// Maximum nodes returned by `workspace_tree`.
pub(crate) const MAX_TREE_NODES: usize = 2000;

/// Validate a workspace-relative request path and return its canonical relative form.
pub(crate) fn validate_request_path(context: &WorkspaceContext, path: &str) -> FerroResult<String> {
    let guard = context.files().guard();
    let resolved = guard.resolve_existing(path)?;
    let relative = guard.relative_from(&resolved)?;
    let metadata = fs::metadata(&resolved)
        .map_err(|error| io_error("Failed to inspect the request file", &relative, &error))?;
    if !metadata.is_file() {
        return Err(path_not_allowed("Request path must be a .ferro.json file").with_path(relative));
    }
    let file_name = resolved
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    if !is_request_file_name(file_name) {
        return Err(
            path_not_allowed("Only files ending in .ferro.json are request files")
                .with_path(relative),
        );
    }
    Ok(relative)
}

pub(crate) fn workspace_tree(context: &WorkspaceContext) -> FerroResult<Value> {
    let tree = context.tree(false)?;
    let view = build_tree_view(
        context.name(),
        tree.request_count,
        &tree.nodes,
        MAX_TREE_NODES,
    );
    to_value(&view)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceTreeView {
    schema_version: u32,
    workspace: String,
    request_count: u32,
    nodes: Vec<TreeNode>,
    truncated: bool,
}

fn build_tree_view(
    workspace: &str,
    request_count: u32,
    nodes: &[TreeNode],
    max_nodes: usize,
) -> WorkspaceTreeView {
    let mut remaining = max_nodes;
    let mut truncated = false;
    let limited = limit_nodes(nodes, &mut remaining, &mut truncated);
    WorkspaceTreeView {
        schema_version: REPORT_SCHEMA_VERSION,
        workspace: workspace.to_owned(),
        request_count,
        nodes: limited,
        truncated,
    }
}

fn limit_nodes(nodes: &[TreeNode], remaining: &mut usize, truncated: &mut bool) -> Vec<TreeNode> {
    let mut output = Vec::new();
    for node in nodes {
        if *remaining == 0 {
            *truncated = true;
            break;
        }
        *remaining -= 1;
        let children = if node.children.is_empty() {
            Vec::new()
        } else {
            limit_nodes(&node.children, remaining, truncated)
        };
        output.push(TreeNode {
            path: node.path.clone(),
            name: node.name.clone(),
            kind: node.kind,
            children,
        });
    }
    output
}

pub(crate) fn request_get(context: &WorkspaceContext, path: &str) -> FerroResult<Value> {
    let relative = validate_request_path(context, path)?;
    let loaded = context.load_request(&relative)?;
    let view = request_view(loaded.path, loaded.name, &loaded.request);
    to_value(&view)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RequestView {
    schema_version: u32,
    path: String,
    name: String,
    method: HttpMethod,
    transport: RequestTransport,
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    settings: SettingsView,
    auth: AuthView,
    params: Vec<KeyView>,
    headers: Vec<KeyView>,
    body: BodyView,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SettingsView {
    timeout_ms: Option<u64>,
    follow_redirects: Option<bool>,
}

#[derive(Debug, Serialize)]
struct AuthView {
    #[serde(rename = "type")]
    kind: &'static str,
    #[serde(rename = "in", skip_serializing_if = "Option::is_none")]
    location: Option<&'static str>,
}

#[derive(Debug, Serialize)]
struct KeyView {
    key: String,
    enabled: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BodyView {
    #[serde(rename = "type")]
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    byte_length: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    field_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    enabled_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    kinds: Option<BodyKinds>,
    #[serde(skip_serializing_if = "Option::is_none")]
    has_file: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    variables_byte_length: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    has_operation_name: Option<bool>,
}

impl BodyView {
    fn new(kind: &'static str) -> Self {
        Self {
            kind,
            byte_length: None,
            field_count: None,
            enabled_count: None,
            kinds: None,
            has_file: None,
            variables_byte_length: None,
            has_operation_name: None,
        }
    }
}

#[derive(Debug, Serialize)]
struct BodyKinds {
    text: usize,
    file: usize,
}

/// Remove literal URL userinfo while keeping the rest of the URL verbatim.
///
/// A raw authority scan is used because request URLs may contain unresolved
/// `{{templates}}` that `url::Url` cannot parse. The scan still recognizes
/// percent-encoded userinfo and leaves query strings, fragments and paths intact.
fn sanitize_url(raw: &str) -> String {
    let Some(authority_start) = authority_start(raw) else {
        return raw.to_owned();
    };
    let rest = &raw[authority_start..];
    let authority_end = rest.find(['/', '?', '#', '\\']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let Some(at) = authority.rfind('@') else {
        return raw.to_owned();
    };
    let mut sanitized = String::with_capacity(raw.len());
    sanitized.push_str(&raw[..authority_start]);
    sanitized.push_str(&authority[at + 1..]);
    sanitized.push_str(&rest[authority_end..]);
    sanitized
}

fn authority_start(raw: &str) -> Option<usize> {
    let offset = raw.len() - raw.trim_start().len();
    let trimmed = &raw[offset..];
    if trimmed.starts_with("//") {
        return Some(offset + 2);
    }
    let colon = trimmed.find(':')?;
    let scheme = &trimmed[..colon];
    if scheme.is_empty()
        || scheme
            .chars()
            .any(|ch| ch.is_whitespace() || matches!(ch, '/' | '?' | '#' | '\\'))
    {
        return None;
    }
    if trimmed[colon + 1..].starts_with("//") {
        Some(offset + colon + 3)
    } else {
        None
    }
}

fn request_view(path: String, name: String, request: &RequestFile) -> RequestView {
    RequestView {
        schema_version: REPORT_SCHEMA_VERSION,
        path,
        name,
        method: request.method,
        transport: request.transport,
        url: sanitize_url(&request.url),
        description: request.description.clone(),
        settings: SettingsView {
            timeout_ms: request.settings.timeout_ms,
            follow_redirects: request.settings.follow_redirects,
        },
        auth: auth_view(&request.auth),
        params: key_views(&request.params),
        headers: key_views(&request.headers),
        body: body_view(&request.body),
    }
}

fn auth_view(auth: &AuthConfig) -> AuthView {
    match auth {
        AuthConfig::None => AuthView {
            kind: "none",
            location: None,
        },
        AuthConfig::Bearer { .. } => AuthView {
            kind: "bearer",
            location: None,
        },
        AuthConfig::Basic { .. } => AuthView {
            kind: "basic",
            location: None,
        },
        AuthConfig::ApiKey { location, .. } => AuthView {
            kind: "apiKey",
            location: Some(match location {
                ApiKeyLocation::Header => "header",
                ApiKeyLocation::Query => "query",
            }),
        },
    }
}

fn key_views(pairs: &[KeyValuePair]) -> Vec<KeyView> {
    pairs
        .iter()
        .map(|pair| KeyView {
            key: pair.key.clone(),
            enabled: pair.enabled,
        })
        .collect()
}

fn body_view(body: &RequestBody) -> BodyView {
    match body {
        RequestBody::None => BodyView::new("none"),
        RequestBody::Json { raw } => BodyView {
            byte_length: Some(raw.len()),
            ..BodyView::new("json")
        },
        RequestBody::Text { raw } => BodyView {
            byte_length: Some(raw.len()),
            ..BodyView::new("text")
        },
        RequestBody::Xml { raw } => BodyView {
            byte_length: Some(raw.len()),
            ..BodyView::new("xml")
        },
        RequestBody::Graphql {
            query,
            variables,
            operation_name,
        } => BodyView {
            byte_length: Some(query.len()),
            variables_byte_length: Some(variables.len()),
            has_operation_name: Some(!operation_name.trim().is_empty()),
            ..BodyView::new("graphql")
        },
        RequestBody::FormUrlEncoded { fields } => BodyView {
            field_count: Some(fields.len()),
            enabled_count: Some(fields.iter().filter(|field| field.enabled).count()),
            ..BodyView::new("formUrlEncoded")
        },
        RequestBody::Multipart { fields } => {
            let mut kinds = BodyKinds { text: 0, file: 0 };
            for field in fields {
                match field.kind {
                    MultipartFieldKind::Text => kinds.text += 1,
                    MultipartFieldKind::File => kinds.file += 1,
                }
            }
            BodyView {
                field_count: Some(fields.len()),
                enabled_count: Some(fields.iter().filter(|field| field.enabled).count()),
                kinds: Some(kinds),
                ..BodyView::new("multipart")
            }
        }
        RequestBody::Binary { file_path } => BodyView {
            has_file: Some(!file_path.trim().is_empty()),
            ..BodyView::new("binary")
        },
    }
}

pub(crate) fn environments_list(context: &WorkspaceContext) -> FerroResult<Value> {
    let environments = context.list_environments()?;
    let view = EnvironmentsView {
        schema_version: REPORT_SCHEMA_VERSION,
        environments,
        default_environment: context.default_environment().map(str::to_owned),
    };
    to_value(&view)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct EnvironmentsView {
    schema_version: u32,
    environments: Vec<EnvironmentSummary>,
    default_environment: Option<String>,
}

/// Build a tool error report without exposing the absolute workspace root.
pub(crate) fn error_report(context: &WorkspaceContext, error: &FerroError) -> ErrorReport {
    let mut report = ErrorReport::from_error(error);
    let roots = root_variants(context.root());
    report.error.message = scrub(&report.error.message, &roots);
    report.error.detail = report
        .error
        .detail
        .as_deref()
        .map(|text| scrub(text, &roots));
    report.error.path = report.error.path.as_deref().map(|text| scrub(text, &roots));
    report
}

fn root_variants(root: &Path) -> Vec<String> {
    let display = display_path(root);
    let canonical = root.to_string_lossy().into_owned();
    let forward = display.replace('\\', "/");
    let mut variants = vec![canonical, display, forward];
    variants.retain(|variant| !variant.is_empty() && variant != "/" && variant != "\\");
    variants.sort_by(|left, right| right.len().cmp(&left.len()).then_with(|| left.cmp(right)));
    variants.dedup();
    variants
}

fn scrub(text: &str, roots: &[String]) -> String {
    let mut output = text.to_owned();
    for root in roots {
        if output.contains(root.as_str()) {
            output = output.replace(root.as_str(), "<workspace>");
        }
    }
    output
}

fn to_value<T: Serialize>(value: &T) -> FerroResult<Value> {
    serde_json::to_value(value).map_err(|error| {
        FerroError::new(ErrorCode::Internal, "Failed to encode a tool result")
            .with_detail(error.to_string())
    })
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use serde_json::json;

    use super::*;
    use crate::models::environment::EnvironmentValue;
    use crate::storage::EnvironmentStore;

    fn write_metadata(root: &Path, contents: &str) {
        let metadata = root.join(".ferroapi");
        fs::create_dir_all(&metadata).expect("metadata dir");
        fs::write(metadata.join("workspace.json"), contents).expect("metadata");
    }

    fn write_request(root: &Path, relative: &str, body: &serde_json::Value) {
        let path = root.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("parent");
        }
        fs::write(path, serde_json::to_vec(body).expect("json")).expect("request");
    }

    fn save_environment(
        root: &Path,
        name: &str,
        public: &[EnvironmentValue],
        secrets: &[EnvironmentValue],
    ) {
        let store = EnvironmentStore::new(root).expect("store");
        store.create(name).expect("create environment");
        let loaded = store.load(name).expect("load");
        store
            .save(name, public, secrets, &loaded.hash, None, false)
            .expect("save");
    }

    fn env_value(key: &str, value: &str, enabled: bool) -> EnvironmentValue {
        EnvironmentValue {
            key: key.to_owned(),
            value: value.to_owned(),
            enabled,
        }
    }

    fn request_body() -> serde_json::Value {
        json!({
            "version": 1,
            "method": "POST",
            "transport": "http",
            "url": "{{baseUrl}}/users/{{id}}",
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
        })
    }

    #[test]
    fn tree_view_is_bounded_deterministically_and_keeps_total_count() {
        let mut nodes = Vec::new();
        for index in 0..2005 {
            nodes.push(TreeNode::request(
                format!("r{index}.ferro.json"),
                format!("r{index}"),
            ));
        }
        let first = build_tree_view("Demo", 2005, &nodes, MAX_TREE_NODES);
        let second = build_tree_view("Demo", 2005, &nodes, MAX_TREE_NODES);
        assert!(first.truncated);
        assert_eq!(first.request_count, 2005);
        assert_eq!(first.nodes.len(), MAX_TREE_NODES);
        assert_eq!(
            serde_json::to_value(&first).expect("json"),
            serde_json::to_value(&second).expect("json")
        );

        let folder = TreeNode::folder(
            "folder".to_owned(),
            "folder".to_owned(),
            vec![
                TreeNode::request("folder/a.ferro.json".to_owned(), "a".to_owned()),
                TreeNode::request("folder/b.ferro.json".to_owned(), "b".to_owned()),
            ],
        );
        let exact = build_tree_view("Demo", 2, std::slice::from_ref(&folder), 4);
        assert!(!exact.truncated);
        assert_eq!(exact.nodes.len(), 1);
        assert_eq!(exact.nodes[0].children.len(), 2);

        let cut = build_tree_view("Demo", 2, &[folder], 2);
        assert!(cut.truncated);
        assert_eq!(cut.nodes.len(), 1);
        assert_eq!(cut.nodes[0].children.len(), 1);
        assert_eq!(
            count_nodes(&cut.nodes),
            2,
            "returned node count matches the limit"
        );
    }

    fn count_nodes(nodes: &[TreeNode]) -> usize {
        nodes
            .iter()
            .map(|node| 1 + count_nodes(&node.children))
            .sum()
    }

    #[test]
    fn workspace_tree_returns_relative_paths_and_no_root() {
        let directory = tempfile::tempdir().expect("workspace");
        let root = directory.path();
        write_metadata(root, r#"{"version":1,"name":"Demo Workspace"}"#);
        write_request(
            root,
            "requests/users.ferro.json",
            &json!({"version": 1, "method": "GET", "url": "https://example.test"}),
        );
        write_request(
            root,
            "health.ferro.json",
            &json!({"version": 1, "method": "GET", "url": "https://example.test/health"}),
        );
        let context = WorkspaceContext::open(root).expect("open");

        let value = workspace_tree(&context).expect("tree");
        assert_eq!(value["schemaVersion"], 1);
        assert_eq!(value["workspace"], "Demo Workspace");
        assert_eq!(value["requestCount"], 2);
        assert_eq!(value["truncated"], false);
        let nodes = value["nodes"].as_array().expect("nodes");
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[0]["kind"], "folder");
        assert_eq!(nodes[0]["path"], "requests");
        assert_eq!(nodes[0]["children"][0]["path"], "requests/users.ferro.json");
        assert_eq!(nodes[0]["children"][0]["name"], "users");
        assert_eq!(nodes[1]["path"], "health.ferro.json");
        let encoded = serde_json::to_string(&value).expect("string");
        assert!(value.get("root").is_none());
        assert!(!encoded.contains(&display_path(root)));
        assert!(!encoded.contains(&root.to_string_lossy().into_owned()));
    }

    #[test]
    fn request_get_returns_a_sanitized_view_and_keeps_the_url_template() {
        let directory = tempfile::tempdir().expect("workspace");
        let root = directory.path();
        write_metadata(
            root,
            r#"{"version":1,"name":"Sanitize","defaultEnvironment":"dev"}"#,
        );
        save_environment(
            root,
            "dev",
            &[env_value("baseUrl", "https://api.example.test", true)],
            &[
                env_value("token", "env-secret-value", true),
                env_value("unused", "another-secret-value", true),
            ],
        );
        write_request(root, "requests/user.ferro.json", &request_body());
        let context = WorkspaceContext::open(root).expect("open");

        let value = request_get(&context, "requests/user.ferro.json").expect("view");
        assert_eq!(value["schemaVersion"], 1);
        assert_eq!(value["path"], "requests/user.ferro.json");
        assert_eq!(value["name"], "user");
        assert_eq!(value["method"], "POST");
        assert_eq!(value["transport"], "http");
        assert_eq!(value["url"], "{{baseUrl}}/users/{{id}}");
        assert_eq!(value["description"], "Fetch a user");
        assert_eq!(value["settings"]["timeoutMs"], 2500);
        assert_eq!(value["settings"]["followRedirects"], false);
        assert_eq!(value["auth"], json!({"type": "bearer"}));
        assert_eq!(
            value["params"],
            json!([
                {"key": "expand", "enabled": true},
                {"key": "debug", "enabled": false}
            ])
        );
        assert_eq!(
            value["headers"],
            json!([
                {"key": "Authorization", "enabled": true},
                {"key": "X-Custom", "enabled": true}
            ])
        );
        assert_eq!(value["body"], json!({"type": "json", "byteLength": 26}));

        for field in ["params", "headers"] {
            for item in value[field].as_array().expect("array") {
                let object = item.as_object().expect("object");
                assert_eq!(object.len(), 2);
                assert!(object.get("value").is_none());
            }
        }
        let encoded = serde_json::to_string(&value).expect("string");
        for secret in [
            "super-secret-token",
            "header-secret",
            "header-value",
            "param-secret",
            "body-secret",
            "hidden",
            "env-secret-value",
            "another-secret-value",
            "password",
        ] {
            assert!(!encoded.contains(secret), "leaked: {secret}");
        }
        assert!(value.get("body").expect("body").get("raw").is_none());
        assert!(value["auth"].get("token").is_none());
    }

    #[test]
    fn sanitize_url_removes_literal_userinfo_and_keeps_everything_else() {
        let cases = [
            (
                "https://url-user:url-pass@example.test/path?q=1",
                "https://example.test/path?q=1",
            ),
            (
                "https://user%40name:p%40ss@example.test/path",
                "https://example.test/path",
            ),
            (
                "https://user:pass@{{host}}/items/{{id}}?q={{q}}#frag",
                "https://{{host}}/items/{{id}}?q={{q}}#frag",
            ),
            (
                "{{scheme}}://user:pass@{{host}}/{{path}}",
                "{{scheme}}://{{host}}/{{path}}",
            ),
            (
                "{{baseUrl}}/users/{{id}}?email=a@b.test#top",
                "{{baseUrl}}/users/{{id}}?email=a@b.test#top",
            ),
            (
                "https://example.test/path?email=a@b.test#top",
                "https://example.test/path?email=a@b.test#top",
            ),
        ];
        for (raw, expected) in cases {
            assert_eq!(sanitize_url(raw), expected, "raw: {raw}");
        }
    }

    #[test]
    fn request_get_strips_url_userinfo_from_the_sanitized_view() {
        let directory = tempfile::tempdir().expect("workspace");
        let root = directory.path();
        write_metadata(root, r#"{"version":1,"name":"Url Sanitize"}"#);
        let cases = [
            (
                "literal.ferro.json",
                "https://url-user:url-pass@example.test/path?q=1",
                "https://example.test/path?q=1",
            ),
            (
                "template.ferro.json",
                "https://user:pass@{{host}}/items/{{id}}?token={{token}}#frag",
                "https://{{host}}/items/{{id}}?token={{token}}#frag",
            ),
            (
                "normal.ferro.json",
                "https://example.test/path?q=1",
                "https://example.test/path?q=1",
            ),
        ];
        let context = WorkspaceContext::open(root).expect("open");
        for (relative, raw_url, expected) in cases {
            write_request(
                root,
                relative,
                &json!({"version": 1, "method": "GET", "url": raw_url}),
            );
            let value = request_get(&context, relative).expect("view");
            assert_eq!(value["url"], expected, "{relative}");
            let encoded = serde_json::to_string(&value).expect("string");
            for secret in ["url-user", "url-pass", "user:pass@"] {
                assert!(!encoded.contains(secret), "{relative} leaked {secret}");
            }
        }
    }

    #[test]
    fn request_get_reports_auth_types_and_body_metadata_without_content() {
        let directory = tempfile::tempdir().expect("workspace");
        let root = directory.path();
        write_metadata(root, r#"{"version":1}"#);
        let cases = [
            (
                "a-apikey.ferro.json",
                json!({
                    "version": 1,
                    "method": "GET",
                    "url": "https://example.test",
                    "auth": {"type": "apiKey", "key": "x-api-key", "value": "api-secret", "in": "query"}
                }),
                json!({"type": "apiKey", "in": "query"}),
                json!({"type": "none"}),
            ),
            (
                "b-form.ferro.json",
                json!({
                    "version": 1,
                    "method": "POST",
                    "url": "https://example.test",
                    "auth": {"type": "basic", "username": "user-name", "password": "pass-secret"},
                    "body": {"type": "formUrlEncoded", "fields": [
                        {"key": "user", "value": "bob", "enabled": true},
                        {"key": "pass", "value": "form-secret", "enabled": false},
                        {"key": "extra", "value": "more", "enabled": true}
                    ]}
                }),
                json!({"type": "basic"}),
                json!({"type": "formUrlEncoded", "fieldCount": 3, "enabledCount": 2}),
            ),
            (
                "c-multipart.ferro.json",
                json!({
                    "version": 1,
                    "method": "POST",
                    "url": "https://example.test",
                    "body": {"type": "multipart", "fields": [
                        {"key": "name", "value": "multipart-secret", "enabled": true, "kind": "text"},
                        {"key": "file", "value": "", "enabled": true, "kind": "file", "filePath": "payload.bin"},
                        {"key": "off", "value": "", "enabled": false, "kind": "file", "filePath": "other.bin"}
                    ]}
                }),
                json!({"type": "none"}),
                json!({"type": "multipart", "fieldCount": 3, "enabledCount": 2, "kinds": {"text": 1, "file": 2}}),
            ),
            (
                "d-binary.ferro.json",
                json!({
                    "version": 1,
                    "method": "POST",
                    "url": "https://example.test",
                    "body": {"type": "binary", "filePath": "payload.bin"}
                }),
                json!({"type": "none"}),
                json!({"type": "binary", "hasFile": true}),
            ),
            (
                "e-text.ferro.json",
                json!({
                    "version": 1,
                    "method": "POST",
                    "url": "https://example.test",
                    "body": {"type": "text", "raw": "hello-secret"}
                }),
                json!({"type": "none"}),
                json!({"type": "text", "byteLength": 12}),
            ),
            (
                "f-xml.ferro.json",
                json!({
                    "version": 1,
                    "method": "POST",
                    "url": "https://example.test",
                    "body": {"type": "xml", "raw": "<a/>"}
                }),
                json!({"type": "none"}),
                json!({"type": "xml", "byteLength": 4}),
            ),
            (
                "g-none.ferro.json",
                json!({"version": 1, "method": "GET", "url": "https://example.test"}),
                json!({"type": "none"}),
                json!({"type": "none"}),
            ),
        ];
        let context = WorkspaceContext::open(root).expect("open");
        for (relative, body, expected_auth, expected_body) in cases {
            write_request(root, relative, &body);
            let value = request_get(&context, relative).expect("view");
            assert_eq!(value["auth"], expected_auth, "{relative}");
            assert_eq!(value["body"], expected_body, "{relative}");
            assert!(value.get("description").is_none());
            let encoded = serde_json::to_string(&value).expect("string");
            for secret in [
                "api-secret",
                "x-api-key",
                "pass-secret",
                "user-name",
                "form-secret",
                "multipart-secret",
                "payload.bin",
                "other.bin",
                "hello-secret",
            ] {
                assert!(!encoded.contains(secret), "{relative} leaked {secret}");
            }
        }
    }

    #[test]
    fn request_get_reports_graphql_body_metadata_without_exposing_content() {
        let directory = tempfile::tempdir().expect("workspace");
        let root = directory.path();
        write_metadata(root, r#"{"version":1}"#);
        let query = "query SecretQuery($token: String!) { viewer(token: $token) { id } }";
        let variables = "{\"token\":\"variable-secret\",\"id\":7}";
        write_request(
            root,
            "graphql.ferro.json",
            &json!({
                "version": 1,
                "method": "POST",
                "url": "https://example.test/graphql",
                "body": {
                    "type": "graphql",
                    "query": query,
                    "variables": variables,
                    "operationName": "SecretOperation"
                }
            }),
        );
        write_request(
            root,
            "unnamed.ferro.json",
            &json!({
                "version": 1,
                "method": "POST",
                "url": "https://example.test/graphql",
                "body": {"type": "graphql", "query": "query { viewer { id } }"}
            }),
        );
        let context = WorkspaceContext::open(root).expect("open");

        let value = request_get(&context, "graphql.ferro.json").expect("view");
        assert_eq!(
            value["body"],
            json!({
                "type": "graphql",
                "byteLength": query.len(),
                "variablesByteLength": variables.len(),
                "hasOperationName": true
            })
        );
        let encoded = serde_json::to_string(&value).expect("string");
        for secret in [
            "SecretQuery",
            "viewer",
            "variable-secret",
            "SecretOperation",
            "token",
        ] {
            assert!(!encoded.contains(secret), "leaked: {secret}");
        }

        let unnamed = request_get(&context, "unnamed.ferro.json").expect("view");
        let expected_query = "query { viewer { id } }";
        assert_eq!(
            unnamed["body"],
            json!({
                "type": "graphql",
                "byteLength": expected_query.len(),
                "variablesByteLength": 0,
                "hasOperationName": false
            })
        );
        let encoded = serde_json::to_string(&unnamed).expect("string");
        assert!(!encoded.contains("viewer"));
    }

    #[test]
    fn request_path_guard_rejects_escapes_non_requests_folders_and_missing() {
        let directory = tempfile::tempdir().expect("workspace");
        let root = directory.path();
        write_metadata(root, r#"{"version":1}"#);
        fs::create_dir_all(root.join("folder")).expect("folder");
        fs::write(root.join("notes.txt"), b"notes").expect("notes");
        write_request(
            root,
            "req.ferro.json",
            &json!({"version": 1, "method": "GET", "url": "https://example.test"}),
        );
        let context = WorkspaceContext::open(root).expect("open");

        let absolute = root.join("req.ferro.json");
        let absolute = absolute.to_string_lossy().into_owned();
        for (path, code) in [
            ("../escape.ferro.json", ErrorCode::PathNotAllowed),
            ("folder/../req.ferro.json", ErrorCode::PathNotAllowed),
            (absolute.as_str(), ErrorCode::PathNotAllowed),
            ("C:/drive.ferro.json", ErrorCode::PathNotAllowed),
            (".ferroapi/workspace.json", ErrorCode::PathNotAllowed),
            ("notes.txt", ErrorCode::PathNotAllowed),
            ("folder", ErrorCode::PathNotAllowed),
            ("missing.ferro.json", ErrorCode::NotFound),
            ("", ErrorCode::PathNotAllowed),
        ] {
            let error = request_get(&context, path).expect_err("must reject");
            assert_eq!(error.code, code, "path: {path}");
        }
        let valid = request_get(&context, "req.ferro.json").expect("valid");
        assert_eq!(valid["path"], "req.ferro.json");
    }

    #[cfg(windows)]
    #[test]
    fn rejects_symlink_request_paths() {
        let directory = tempfile::tempdir().expect("workspace");
        let outside = tempfile::tempdir().expect("outside");
        write_metadata(directory.path(), r#"{"version":1}"#);
        let target = outside.path().join("secret.ferro.json");
        fs::write(
            &target,
            serde_json::to_vec(
                &json!({"version": 1, "method": "GET", "url": "https://example.test"}),
            )
            .expect("json"),
        )
        .expect("target");
        let link = directory.path().join("link.ferro.json");
        if std::os::windows::fs::symlink_file(&target, &link).is_err() {
            return;
        }
        let context = WorkspaceContext::open(directory.path()).expect("open");
        let error = request_get(&context, "link.ferro.json").expect_err("symlink");
        assert_eq!(error.code, ErrorCode::PathNotAllowed);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_request_paths() {
        let directory = tempfile::tempdir().expect("workspace");
        let outside = tempfile::tempdir().expect("outside");
        write_metadata(directory.path(), r#"{"version":1}"#);
        let target = outside.path().join("secret.ferro.json");
        fs::write(
            &target,
            serde_json::to_vec(
                &json!({"version": 1, "method": "GET", "url": "https://example.test"}),
            )
            .expect("json"),
        )
        .expect("target");
        let link = directory.path().join("link.ferro.json");
        std::os::unix::fs::symlink(&target, &link).expect("symlink");
        let context = WorkspaceContext::open(directory.path()).expect("open");
        let error = request_get(&context, "link.ferro.json").expect_err("symlink");
        assert_eq!(error.code, ErrorCode::PathNotAllowed);
    }

    #[test]
    fn environments_list_reports_counts_and_default_without_values() {
        let directory = tempfile::tempdir().expect("workspace");
        let root = directory.path();
        write_metadata(
            root,
            r#"{"version":1,"name":"Env Demo","defaultEnvironment":"staging"}"#,
        );
        save_environment(
            root,
            "dev",
            &[
                env_value("baseUrl", "https://dev.example.test", true),
                env_value("disabled", "public-disabled-value", false),
            ],
            &[env_value("token", "dev-token-secret", true)],
        );
        save_environment(
            root,
            "staging",
            &[env_value("baseUrl", "https://staging.example.test", true)],
            &[
                env_value("token", "staging-token-secret", true),
                env_value("other", "staging-other-secret", true),
            ],
        );
        let context = WorkspaceContext::open(root).expect("open");
        let value = environments_list(&context).expect("list");
        assert_eq!(value["schemaVersion"], 1);
        assert_eq!(value["defaultEnvironment"], "staging");
        assert_eq!(
            value["environments"],
            json!([
                {"name": "dev", "valueCount": 2, "secretCount": 1},
                {"name": "staging", "valueCount": 1, "secretCount": 2}
            ])
        );
        let encoded = serde_json::to_string(&value).expect("string");
        for secret in [
            "https://dev.example.test",
            "public-disabled-value",
            "dev-token-secret",
            "https://staging.example.test",
            "staging-token-secret",
            "staging-other-secret",
        ] {
            assert!(!encoded.contains(secret), "leaked: {secret}");
        }

        let empty = tempfile::tempdir().expect("empty");
        let empty_context = WorkspaceContext::open(empty.path()).expect("open empty");
        let value = environments_list(&empty_context).expect("list empty");
        assert_eq!(value["environments"], json!([]));
        assert_eq!(value["defaultEnvironment"], Value::Null);
    }

    #[test]
    fn error_reports_scrub_the_workspace_root() {
        let directory = tempfile::tempdir().expect("workspace");
        let context = WorkspaceContext::open(directory.path()).expect("open");
        let root = display_path(context.root());
        let error = FerroError::new(ErrorCode::Io, format!("Failed under {root}"))
            .with_detail(format!("root: {root}/file"))
            .with_path(format!("{root}/requests/a.ferro.json"));
        let report = error_report(&context, &error);
        assert_eq!(report.schema_version, 1);
        assert!(!report.ok);
        assert_eq!(report.error.code, ErrorCode::Io);
        let encoded = serde_json::to_string(&report).expect("string");
        assert!(!encoded.contains(&root));
        assert!(encoded.contains("<workspace>"));
    }

    #[test]
    fn validate_request_path_accepts_normalized_workspace_relative_paths() {
        let directory = tempfile::tempdir().expect("workspace");
        let root = directory.path();
        write_metadata(root, r#"{"version":1}"#);
        write_request(
            root,
            "requests/a.ferro.json",
            &json!({"version": 1, "method": "GET", "url": "https://example.test"}),
        );
        let context = WorkspaceContext::open(root).expect("open");
        assert_eq!(
            validate_request_path(&context, "requests/a.ferro.json").expect("relative"),
            "requests/a.ferro.json"
        );
    }
}
