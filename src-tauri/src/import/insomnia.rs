//! Insomnia v4 export import.
//!
//! Insomnia stores workspaces, request groups, requests and environments as a
//! flat `resources` array. Groups are joined into folder paths through their
//! `parentId` chain.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::environment::EnvironmentValue;
use crate::models::import::{
    ImportFormat, ImportPlan, ImportWarning, PlannedEnvironment, PlannedRequest, join,
};
use crate::models::request::{
    ApiKeyLocation, AuthConfig, HttpMethod, KeyValuePair, MultipartField, MultipartFieldKind,
    RequestBody, RequestFile, RequestSettings, RequestTransport,
};
use crate::template::is_valid_variable_name;

use super::naming::{NameRegistry, clean_display_name, safe_relative_file};

const MAX_REQUESTS: usize = 2000;
const MAX_DEPTH: usize = 32;

/// Parse an Insomnia v4 export (`{"_type": "export", "resources": [...]}`).
pub fn parse_export(root: &Value) -> FerroResult<ImportPlan> {
    let Some(resources) = root.get("resources").and_then(Value::as_array) else {
        return Err(FerroError::new(
            ErrorCode::Parse,
            "The Insomnia export does not contain any resources",
        ));
    };

    let mut groups: HashMap<&str, &Value> = HashMap::new();
    let mut workspaces: HashSet<&str> = HashSet::new();
    let mut source_name = "Insomnia export".to_owned();
    let mut found_workspace_name = false;
    for resource in resources {
        let Some(id) = resource.get("_id").and_then(Value::as_str) else {
            continue;
        };
        match resource.get("_type").and_then(Value::as_str) {
            Some("workspace") => {
                workspaces.insert(id);
                if !found_workspace_name {
                    source_name = resource
                        .get("name")
                        .and_then(Value::as_str)
                        .map(|name| clean_display_name(name, "Insomnia export"))
                        .unwrap_or_else(|| "Insomnia export".to_owned());
                    found_workspace_name = true;
                }
            }
            Some("request_group") => {
                groups.insert(id, resource);
            }
            _ => {}
        }
    }

    let mut plan = ImportPlan::new(ImportFormat::Insomnia, source_name);
    let mut names = NameRegistry::default();
    let mut environment_names = HashSet::new();

    // Empty folders still appear in the preview when they belong to the export.
    for resource in resources {
        if resource.get("_type").and_then(Value::as_str) != Some("request_group") {
            continue;
        }
        let Some(id) = resource.get("_id").and_then(Value::as_str) else {
            continue;
        };
        if let FolderResolution::Path(path) = resolve_folder(Some(id), &groups, &workspaces) {
            record_folder(&mut plan, &path);
        }
    }

    for resource in resources {
        if resource.get("_type").and_then(Value::as_str) != Some("request") {
            continue;
        }
        let raw_name = resource
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Request");
        let cleaned = clean_display_name(raw_name, "Request");
        let folder = match resolve_folder(
            resource.get("parentId").and_then(Value::as_str),
            &groups,
            &workspaces,
        ) {
            FolderResolution::Path(path) => {
                record_folder(&mut plan, &path);
                path
            }
            FolderResolution::Cycle => {
                plan.warnings.push(ImportWarning::new(
                    &cleaned,
                    "The folder hierarchy contains a cycle; the request was skipped",
                ));
                continue;
            }
            FolderResolution::TooDeep => {
                plan.warnings.push(ImportWarning::new(
                    &cleaned,
                    "Folders deeper than 32 levels were skipped",
                ));
                continue;
            }
        };
        if plan.requests.len() >= MAX_REQUESTS {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "This export contains more than 2000 requests",
            ));
        }
        let name = names.unique(&folder, &cleaned);
        let path = join(&folder, &name);
        let request = parse_request(resource, &path, &mut plan);
        plan.requests.push(PlannedRequest {
            folder,
            name,
            request,
        });
    }

    for resource in resources {
        if resource.get("_type").and_then(Value::as_str) != Some("environment") {
            continue;
        }
        let Some(data) = resource.get("data").and_then(Value::as_object) else {
            continue;
        };
        let mut values = Vec::new();
        for (key, value) in data {
            if key.trim().is_empty() {
                continue;
            }
            values.push(EnvironmentValue {
                key: key.clone(),
                value: value_as_text(value),
                enabled: true,
            });
        }
        if values.is_empty() {
            continue;
        }
        let raw_name = resource
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Environment");
        let name = clean_display_name(raw_name, "Environment");
        let name = unique_environment_name(&mut environment_names, &name);
        plan.environments.push(PlannedEnvironment {
            name,
            values,
            secrets: Vec::new(),
        });
    }

    Ok(plan)
}

enum FolderResolution {
    Path(String),
    Cycle,
    TooDeep,
}

fn resolve_folder(
    parent: Option<&str>,
    groups: &HashMap<&str, &Value>,
    workspaces: &HashSet<&str>,
) -> FolderResolution {
    let mut segments = Vec::new();
    let mut visited = HashSet::new();
    let mut current = parent;
    while let Some(id) = current {
        if workspaces.contains(id) {
            break;
        }
        if !visited.insert(id) {
            return FolderResolution::Cycle;
        }
        if segments.len() >= MAX_DEPTH {
            return FolderResolution::TooDeep;
        }
        let Some(group) = groups.get(id) else {
            break;
        };
        let name = group
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Folder");
        segments.push(clean_display_name(name, "Folder"));
        current = group.get("parentId").and_then(Value::as_str);
    }

    let mut folder = String::new();
    for segment in segments.iter().rev() {
        folder = join(&folder, segment);
    }
    FolderResolution::Path(folder)
}

fn record_folder(plan: &mut ImportPlan, path: &str) {
    if path.is_empty() {
        return;
    }
    let mut folder = String::new();
    for segment in path.split('/') {
        folder = join(&folder, segment);
        if !plan.folders.contains(&folder) {
            plan.folders.push(folder.clone());
        }
    }
}

fn parse_request(resource: &Value, path: &str, plan: &mut ImportPlan) -> RequestFile {
    let method = parse_method(resource.get("method").and_then(Value::as_str), path, plan);
    let (url, params) = request_url(resource);
    let headers = request_headers(resource);
    let auth = request_auth(resource.get("authentication"), path, plan);
    let body = request_body(resource.get("body"), path, plan);
    let description = resource
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|description| !description.is_empty())
        .map(str::to_owned);
    let follow_redirects = match resource.get("settingFollowRedirects") {
        Some(Value::String(value)) if value.eq_ignore_ascii_case("enabled") => Some(true),
        Some(Value::String(value)) if value.eq_ignore_ascii_case("disabled") => Some(false),
        Some(Value::Bool(value)) => Some(*value),
        _ => None,
    };

    RequestFile {
        version: 1,
        transport: RequestTransport::Http,
        method,
        url,
        params,
        headers,
        auth,
        body,
        settings: RequestSettings {
            timeout_ms: None,
            follow_redirects,
        },
        description,
        extra: serde_json::Map::new(),
    }
}

fn parse_method(raw: Option<&str>, path: &str, plan: &mut ImportPlan) -> HttpMethod {
    let Some(raw) = raw.map(str::trim).filter(|method| !method.is_empty()) else {
        return HttpMethod::Get;
    };
    match raw.to_ascii_uppercase().as_str() {
        "GET" => HttpMethod::Get,
        "POST" => HttpMethod::Post,
        "PUT" => HttpMethod::Put,
        "PATCH" => HttpMethod::Patch,
        "DELETE" => HttpMethod::Delete,
        "HEAD" => HttpMethod::Head,
        "OPTIONS" => HttpMethod::Options,
        other => {
            plan.warnings.push(ImportWarning::new(
                path,
                format!("Unsupported HTTP method: {other}"),
            ));
            HttpMethod::Get
        }
    }
}

fn request_url(resource: &Value) -> (String, Vec<KeyValuePair>) {
    let raw = resource
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let mut url = normalize_templates(raw);
    let mut params = Vec::new();
    for entry in resource
        .get("parameters")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(name) = entry.get("name").and_then(Value::as_str) else {
            continue;
        };
        if name.trim().is_empty() {
            continue;
        }
        params.push(KeyValuePair {
            key: normalize_templates(name),
            value: entry
                .get("value")
                .map(value_as_text)
                .map(|value| normalize_templates(&value))
                .unwrap_or_default(),
            enabled: !entry
                .get("disabled")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        });
    }
    if let Some((base, query)) = url.split_once('?') {
        let base = base.to_owned();
        let query = query.to_owned();
        if params.is_empty() {
            params = query_params(&query);
        }
        url = base;
    }
    (url, params)
}

fn query_params(query: &str) -> Vec<KeyValuePair> {
    query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            KeyValuePair {
                key: normalize_templates(key),
                value: normalize_templates(value),
                enabled: true,
            }
        })
        .collect()
}

fn request_headers(resource: &Value) -> Vec<KeyValuePair> {
    let mut headers = Vec::new();
    for entry in resource
        .get("headers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(name) = entry.get("name").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if name.is_empty()
            || name.eq_ignore_ascii_case("host")
            || name.eq_ignore_ascii_case("content-length")
            || name.eq_ignore_ascii_case("content-type")
        {
            continue;
        }
        headers.push(KeyValuePair {
            key: normalize_templates(name),
            value: entry
                .get("value")
                .map(value_as_text)
                .map(|value| normalize_templates(&value))
                .unwrap_or_default(),
            enabled: !entry
                .get("disabled")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        });
    }
    headers
}

fn request_body(value: Option<&Value>, path: &str, plan: &mut ImportPlan) -> RequestBody {
    let Some(body) = value.filter(|body| body.is_object()) else {
        return RequestBody::None;
    };
    let mime = body
        .get("mimeType")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let text = body.get("text").and_then(Value::as_str).unwrap_or_default();
    let params = body.get("params").and_then(Value::as_array);

    if mime == "application/graphql" || mime == "application/graphql+json" {
        return graphql_body(text);
    }
    if mime == "application/json" || mime.ends_with("+json") {
        return if text.is_empty() {
            RequestBody::None
        } else {
            RequestBody::Json {
                raw: normalize_templates(text),
            }
        };
    }
    if mime == "application/xml" || mime == "text/xml" || mime.ends_with("+xml") {
        return if text.is_empty() {
            RequestBody::None
        } else {
            RequestBody::Xml {
                raw: normalize_templates(text),
            }
        };
    }
    if mime == "application/x-www-form-urlencoded" {
        let fields = match params {
            Some(entries) => form_fields(entries),
            None => query_params(text),
        };
        return if fields.is_empty() {
            RequestBody::None
        } else {
            RequestBody::FormUrlEncoded { fields }
        };
    }
    if mime == "multipart/form-data" {
        let fields = multipart_fields(params.map(Vec::as_slice).unwrap_or(&[]), path, plan);
        return if fields.is_empty() {
            RequestBody::None
        } else {
            RequestBody::Multipart { fields }
        };
    }
    if text.is_empty() {
        RequestBody::None
    } else {
        RequestBody::Text {
            raw: normalize_templates(text),
        }
    }
}

fn graphql_body(text: &str) -> RequestBody {
    if text.trim().is_empty() {
        return RequestBody::None;
    }
    if let Ok(value) = serde_json::from_str::<Value>(text)
        && let Some(query) = value.get("query").and_then(Value::as_str)
    {
        let variables = value
            .get("variables")
            .map(graphql_variables)
            .unwrap_or_default();
        let operation_name = value
            .get("operationName")
            .or_else(|| value.get("operation_name"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        return RequestBody::Graphql {
            query: normalize_templates(query),
            variables: normalize_templates(&variables),
            operation_name: normalize_templates(operation_name),
        };
    }
    RequestBody::Graphql {
        query: normalize_templates(text),
        variables: String::new(),
        operation_name: String::new(),
    }
}

fn graphql_variables(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

fn form_fields(entries: &[Value]) -> Vec<KeyValuePair> {
    entries
        .iter()
        .filter_map(|entry| {
            let name = entry
                .get("name")
                .or_else(|| entry.get("key"))
                .and_then(Value::as_str)?;
            if name.trim().is_empty() {
                return None;
            }
            Some(KeyValuePair {
                key: normalize_templates(name),
                value: entry
                    .get("value")
                    .map(value_as_text)
                    .map(|value| normalize_templates(&value))
                    .unwrap_or_default(),
                enabled: !entry
                    .get("disabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            })
        })
        .collect()
}

fn multipart_fields(entries: &[Value], path: &str, plan: &mut ImportPlan) -> Vec<MultipartField> {
    let mut fields = Vec::new();
    for entry in entries {
        let Some(name) = entry
            .get("name")
            .or_else(|| entry.get("key"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        if name.trim().is_empty() {
            continue;
        }
        let is_file = entry.get("type").and_then(Value::as_str) == Some("file")
            || entry.get("fileName").is_some();
        if is_file {
            plan.warnings.push(ImportWarning::new(
                path,
                "A file part was imported without a workspace file. Attach it before sending.",
            ));
            fields.push(MultipartField {
                key: normalize_templates(name),
                value: String::new(),
                enabled: false,
                kind: MultipartFieldKind::File,
                file_path: entry
                    .get("fileName")
                    .and_then(Value::as_str)
                    .and_then(safe_relative_file),
            });
            continue;
        }
        fields.push(MultipartField {
            key: normalize_templates(name),
            value: entry
                .get("value")
                .map(value_as_text)
                .map(|value| normalize_templates(&value))
                .unwrap_or_default(),
            enabled: !entry
                .get("disabled")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            kind: MultipartFieldKind::Text,
            file_path: None,
        });
    }
    fields
}

fn request_auth(value: Option<&Value>, path: &str, plan: &mut ImportPlan) -> AuthConfig {
    let Some(auth) = value.filter(|auth| auth.is_object()) else {
        return AuthConfig::None;
    };
    let raw_type = auth
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    let kind = raw_type.to_ascii_lowercase();
    let field = |name: &str| -> String {
        auth.get(name)
            .map(value_as_text)
            .map(|value| normalize_templates(&value))
            .unwrap_or_default()
    };
    match kind.as_str() {
        "" | "none" => AuthConfig::None,
        "bearer" => {
            let prefix = auth
                .get("prefix")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|prefix| !prefix.is_empty());
            if let Some(prefix) = prefix
                && !prefix.eq_ignore_ascii_case("bearer")
            {
                plan.warnings.push(ImportWarning::new(
                    path,
                    "The custom bearer prefix was ignored",
                ));
            }
            AuthConfig::Bearer {
                token: field("token"),
            }
        }
        "basic" => AuthConfig::Basic {
            username: field("username"),
            password: field("password"),
        },
        "apikey" => {
            let add_to = auth
                .get("addTo")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            let location = match add_to.as_str() {
                "query" | "queryparams" => ApiKeyLocation::Query,
                "cookie" => {
                    plan.warnings.push(ImportWarning::new(
                        path,
                        "API keys in cookies are not supported; the key was skipped",
                    ));
                    return AuthConfig::None;
                }
                _ => ApiKeyLocation::Header,
            };
            AuthConfig::ApiKey {
                key: field("key"),
                value: field("value"),
                location,
            }
        }
        _ => {
            plan.warnings.push(ImportWarning::new(
                path,
                format!("Unsupported Insomnia auth type: {raw_type}"),
            ));
            AuthConfig::None
        }
    }
}

/// Rewrite Insomnia `{{ _.name }}` tags into Ferro `{{name}}` tags.
fn normalize_templates(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("{{") {
        output.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            output.push_str(&rest[start..]);
            return output;
        };
        let inner = after[..end].trim();
        let token = &rest[start..start + 2 + end + 2];
        match inner.strip_prefix("_.") {
            Some(name) if is_valid_variable_name(name) => {
                output.push_str("{{");
                output.push_str(name);
                output.push_str("}}");
            }
            _ => output.push_str(token),
        }
        rest = &after[end + 2..];
    }
    output.push_str(rest);
    output
}

fn value_as_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        Value::Bool(flag) => flag.to_string(),
        Value::Null => String::new(),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

fn unique_environment_name(used: &mut HashSet<String>, name: &str) -> String {
    if used.insert(name.to_lowercase()) {
        return name.to_owned();
    }
    for index in 2..=9999_u32 {
        let candidate = format!("{name} ({index})");
        if used.insert(candidate.to_lowercase()) {
            return candidate;
        }
    }
    name.to_owned()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::parse_export;
    use crate::models::import::ImportFormat;
    use crate::models::request::{ApiKeyLocation, AuthConfig, MultipartFieldKind, RequestBody};

    #[test]
    fn imports_a_full_export() {
        let export = json!({
            "_type": "export",
            "__export_format": 4,
            "resources": [
                { "_id": "wrk_1", "_type": "workspace", "name": "Demo" },
                { "_id": "fld_1", "_type": "request_group", "parentId": "wrk_1", "name": "Users" },
                {
                    "_id": "req_1",
                    "_type": "request",
                    "parentId": "fld_1",
                    "name": "List users",
                    "method": "GET",
                    "url": "https://api.example.test/users?active=true",
                    "parameters": [{ "name": "active", "value": "true" }],
                    "headers": [
                        { "name": "Accept", "value": "application/json" },
                        { "name": "Host", "value": "api.example.test" }
                    ],
                    "authentication": { "type": "bearer", "token": "{{ _.token }}" },
                    "body": {
                        "mimeType": "application/json",
                        "text": "{\"baseUrl\":\"{{ _.baseUrl }}\"}"
                    },
                    "settingFollowRedirects": "enabled",
                    "description": "  List users  "
                },
                {
                    "_id": "env_1",
                    "_type": "environment",
                    "parentId": "wrk_1",
                    "name": "Staging",
                    "data": { "baseUrl": "https://staging.test", "token": "abc" }
                }
            ]
        });
        let plan = parse_export(&export).expect("parse");
        assert_eq!(plan.format, ImportFormat::Insomnia);
        assert_eq!(plan.source_name, "Demo");
        assert_eq!(plan.folders, vec!["Users".to_owned()]);
        assert_eq!(plan.requests.len(), 1);
        let request = &plan.requests[0];
        assert_eq!(request.folder, "Users");
        assert_eq!(request.name, "List users");
        assert_eq!(request.request.url, "https://api.example.test/users");
        assert_eq!(request.request.params.len(), 1);
        assert_eq!(request.request.headers.len(), 1);
        assert_eq!(request.request.headers[0].key, "Accept");
        assert_eq!(
            request.request.auth,
            AuthConfig::Bearer {
                token: "{{token}}".to_owned()
            }
        );
        assert!(matches!(request.request.body, RequestBody::Json { .. }));
        assert_eq!(request.request.settings.follow_redirects, Some(true));
        assert_eq!(request.request.description.as_deref(), Some("List users"));
        assert_eq!(plan.environments[0].name, "Staging");
        assert_eq!(plan.environments[0].values.len(), 2);
    }

    #[test]
    fn imports_graphql_json_and_plain_text_bodies() {
        let export = json!({
            "_type": "export",
            "resources": [{
                "_id": "wrk_1", "_type": "workspace", "name": "Demo"
            }, {
                "_id": "req_1",
                "_type": "request",
                "parentId": "wrk_1",
                "name": "GraphQL JSON",
                "method": "POST",
                "url": "https://api.example.test/graphql",
                "body": {
                    "mimeType": "application/graphql",
                    "text": "{\"query\":\"query($id: ID!){ user(id:$id){ id } }\",\"variables\":{\"id\":\"{{ _.userId }}\"},\"operationName\":\"User\"}"
                }
            }, {
                "_id": "req_2",
                "_type": "request",
                "parentId": "wrk_1",
                "name": "GraphQL text",
                "method": "POST",
                "url": "https://api.example.test/graphql",
                "body": { "mimeType": "application/graphql", "text": "query { ping }" }
            }]
        });
        let plan = parse_export(&export).expect("parse");
        let RequestBody::Graphql {
            query,
            variables,
            operation_name,
        } = &plan.requests[0].request.body
        else {
            panic!("expected graphql body");
        };
        assert!(query.contains("user(id:$id)"));
        assert_eq!(variables, "{\"id\":\"{{userId}}\"}");
        assert_eq!(operation_name, "User");
        let RequestBody::Graphql { query, .. } = &plan.requests[1].request.body else {
            panic!("expected graphql body");
        };
        assert_eq!(query, "query { ping }");
    }

    #[test]
    fn imports_form_multipart_xml_and_text_bodies() {
        let export = json!({
            "_type": "export",
            "resources": [{
                "_id": "wrk_1", "_type": "workspace", "name": "Demo"
            }, {
                "_id": "form", "_type": "request", "parentId": "wrk_1", "name": "Form",
                "method": "POST", "url": "https://example.test/form",
                "body": {
                    "mimeType": "application/x-www-form-urlencoded",
                    "params": [{ "name": "a", "value": "1" }]
                }
            }, {
                "_id": "multipart", "_type": "request", "parentId": "wrk_1", "name": "Multipart",
                "method": "POST", "url": "https://example.test/upload",
                "body": {
                    "mimeType": "multipart/form-data",
                    "params": [
                        { "name": "file", "type": "file", "fileName": "data/logo.png" },
                        { "name": "note", "value": "hi" }
                    ]
                }
            }, {
                "_id": "xml", "_type": "request", "parentId": "wrk_1", "name": "Xml",
                "method": "POST", "url": "https://example.test/xml",
                "body": { "mimeType": "application/xml", "text": "<ping/>" }
            }, {
                "_id": "text", "_type": "request", "parentId": "wrk_1", "name": "Text",
                "method": "POST", "url": "https://example.test/text",
                "body": { "mimeType": "text/plain", "text": "hello" }
            }]
        });
        let plan = parse_export(&export).expect("parse");
        let RequestBody::FormUrlEncoded { fields } = &plan.requests[0].request.body else {
            panic!("expected form body");
        };
        assert_eq!(fields.len(), 1);
        let RequestBody::Multipart { fields } = &plan.requests[1].request.body else {
            panic!("expected multipart body");
        };
        assert_eq!(fields.len(), 2);
        let file = fields
            .iter()
            .find(|field| field.key == "file")
            .expect("file field");
        assert_eq!(file.kind, MultipartFieldKind::File);
        assert!(!file.enabled);
        assert_eq!(file.file_path.as_deref(), Some("data/logo.png"));
        assert!(matches!(
            plan.requests[2].request.body,
            RequestBody::Xml { .. }
        ));
        assert!(matches!(
            plan.requests[3].request.body,
            RequestBody::Text { .. }
        ));
        assert!(
            plan.warnings
                .iter()
                .any(|warning| warning.message.contains("file part"))
        );
    }

    #[test]
    fn imports_environments_and_deduplicates_names() {
        let export = json!({
            "_type": "export",
            "resources": [{
                "_id": "wrk_1", "_type": "workspace", "name": "Demo"
            }, {
                "_id": "env_1", "_type": "environment", "parentId": "wrk_1", "name": "Staging",
                "data": { "port": 8080, "debug": true, "empty": null }
            }, {
                "_id": "env_2", "_type": "environment", "parentId": "wrk_1", "name": "staging",
                "data": { "port": 9090 }
            }]
        });
        let plan = parse_export(&export).expect("parse");
        assert_eq!(plan.environments.len(), 2);
        assert_eq!(plan.environments[0].name, "Staging");
        assert_eq!(plan.environments[1].name, "staging (2)");
        let values = &plan.environments[0].values;
        assert_eq!(
            values
                .iter()
                .find(|value| value.key == "port")
                .map(|value| value.value.as_str()),
            Some("8080")
        );
        assert_eq!(
            values
                .iter()
                .find(|value| value.key == "debug")
                .map(|value| value.value.as_str()),
            Some("true")
        );
        assert_eq!(
            values
                .iter()
                .find(|value| value.key == "empty")
                .map(|value| value.value.as_str()),
            Some("")
        );
    }

    #[test]
    fn imports_api_keys_and_warns_about_unsupported_auth() {
        let export = json!({
            "_type": "export",
            "resources": [{
                "_id": "wrk_1", "_type": "workspace", "name": "Demo"
            }, {
                "_id": "query", "_type": "request", "parentId": "wrk_1", "name": "Query key",
                "url": "https://example.test",
                "authentication": {
                    "type": "apikey", "key": "api_key", "value": "secret", "addTo": "query"
                }
            }, {
                "_id": "cookie", "_type": "request", "parentId": "wrk_1", "name": "Cookie key",
                "url": "https://example.test",
                "authentication": {
                    "type": "apikey", "key": "api_key", "value": "secret", "addTo": "cookie"
                }
            }, {
                "_id": "oauth", "_type": "request", "parentId": "wrk_1", "name": "OAuth",
                "url": "https://example.test",
                "authentication": { "type": "oauth2" }
            }, {
                "_id": "header", "_type": "request", "parentId": "wrk_1", "name": "Header key",
                "url": "https://example.test",
                "authentication": { "type": "apikey", "key": "X-Key", "value": "v" }
            }]
        });
        let plan = parse_export(&export).expect("parse");
        assert_eq!(
            plan.requests[0].request.auth,
            AuthConfig::ApiKey {
                key: "api_key".to_owned(),
                value: "secret".to_owned(),
                location: ApiKeyLocation::Query,
            }
        );
        assert_eq!(plan.requests[1].request.auth, AuthConfig::None);
        assert_eq!(plan.requests[2].request.auth, AuthConfig::None);
        assert_eq!(
            plan.requests[3].request.auth,
            AuthConfig::ApiKey {
                key: "X-Key".to_owned(),
                value: "v".to_owned(),
                location: ApiKeyLocation::Header,
            }
        );
        assert!(
            plan.warnings
                .iter()
                .any(|warning| warning.message.contains("cookies"))
        );
        assert!(plan.warnings.iter().any(|warning| {
            warning
                .message
                .contains("Unsupported Insomnia auth type: oauth2")
        }));
    }

    #[test]
    fn skips_requests_in_a_parent_cycle() {
        let export = json!({
            "_type": "export",
            "resources": [{
                "_id": "wrk_1", "_type": "workspace", "name": "Demo"
            }, {
                "_id": "a", "_type": "request_group", "parentId": "b", "name": "A"
            }, {
                "_id": "b", "_type": "request_group", "parentId": "a", "name": "B"
            }, {
                "_id": "req", "_type": "request", "parentId": "a", "name": "Loop",
                "url": "https://example.test"
            }]
        });
        let plan = parse_export(&export).expect("parse");
        assert!(plan.requests.is_empty());
        assert!(
            plan.warnings
                .iter()
                .any(|warning| warning.message.contains("cycle"))
        );
    }

    #[test]
    fn rewrites_insomnia_templates_only() {
        assert_eq!(
            super::normalize_templates("{{ _.baseUrl }}/x"),
            "{{baseUrl}}/x"
        );
        assert_eq!(super::normalize_templates("{{ other }}"), "{{ other }}");
        assert_eq!(
            super::normalize_templates("{{ _.bad name }}"),
            "{{ _.bad name }}"
        );
    }
}
