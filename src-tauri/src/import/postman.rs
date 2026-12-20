//! Postman Collection v2.0/v2.1 and Postman environment import.

use std::collections::{BTreeSet, HashSet};

use serde_json::Value;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::environment::EnvironmentValue;
use crate::models::import::{
    ImportFormat, ImportPlan, ImportWarning, PlannedEnvironment, PlannedRequest, join,
};
use crate::models::request::{
    ApiKeyLocation, AuthConfig, HttpMethod, KeyValuePair, MultipartField, MultipartFieldKind,
    RequestBody, RequestFile, RequestTransport,
};

use super::naming::{NameRegistry, clean_display_name, safe_relative_file, template_name};

const MAX_REQUESTS: usize = 2000;
const MAX_DEPTH: usize = 32;

pub fn parse_collection(root: &Value) -> FerroResult<ImportPlan> {
    let source_name = collection_name(root);
    let mut plan = ImportPlan::new(ImportFormat::Postman, source_name.clone());
    let mut names = NameRegistry::default();
    let mut placeholders = BTreeSet::new();
    let mut values = Vec::new();
    let mut secrets = Vec::new();

    if let Some(variables) = root.get("variables").and_then(Value::as_array) {
        for variable in variables {
            let Some(key) = variable.get("key").and_then(Value::as_str) else {
                continue;
            };
            if key.trim().is_empty() {
                continue;
            }
            let value = variable
                .get("value")
                .and_then(value_as_string)
                .unwrap_or_default();
            let secret = variable.get("type").and_then(Value::as_str) == Some("secret");
            let entry = EnvironmentValue {
                key: key.to_owned(),
                value,
                enabled: true,
            };
            if secret {
                secrets.push(entry);
            } else {
                values.push(entry);
            }
        }
    }
    if !values.is_empty() || !secrets.is_empty() {
        plan.environments.push(PlannedEnvironment {
            name: source_name.clone(),
            values: values.clone(),
            secrets: secrets.clone(),
        });
    }

    let inherited_auth = root.get("auth");
    if let Some(items) = root.get("item").and_then(Value::as_array) {
        parse_items(
            items,
            "",
            inherited_auth,
            &mut plan,
            &mut names,
            &mut placeholders,
            0,
        )?;
    }

    if !placeholders.is_empty() {
        let mut known: HashSet<String> = plan
            .environments
            .iter()
            .flat_map(|environment| {
                environment
                    .values
                    .iter()
                    .chain(environment.secrets.iter())
                    .map(|value| value.key.clone())
            })
            .collect();
        let environment = match plan.environments.first_mut() {
            Some(environment) => environment,
            None => {
                plan.environments.push(PlannedEnvironment {
                    name: source_name,
                    values: Vec::new(),
                    secrets: Vec::new(),
                });
                plan.environments.first_mut().expect("environment")
            }
        };
        for placeholder in placeholders {
            if known.insert(placeholder.clone()) {
                environment.values.push(EnvironmentValue {
                    key: placeholder,
                    value: String::new(),
                    enabled: true,
                });
            }
        }
    }

    Ok(plan)
}

pub fn parse_environment(root: &Value) -> FerroResult<ImportPlan> {
    let name = root
        .get("name")
        .and_then(Value::as_str)
        .map(|name| clean_display_name(name, "Environment"))
        .unwrap_or_else(|| "Environment".to_owned());
    let mut plan = ImportPlan::new(ImportFormat::PostmanEnvironment, name.clone());
    let mut values = Vec::new();
    let mut secrets = Vec::new();
    if let Some(entries) = root.get("values").and_then(Value::as_array) {
        for entry in entries {
            let Some(key) = entry.get("key").and_then(Value::as_str) else {
                continue;
            };
            if key.trim().is_empty() {
                continue;
            }
            let value = entry
                .get("value")
                .and_then(value_as_string)
                .unwrap_or_default();
            let item = EnvironmentValue {
                key: key.to_owned(),
                value,
                enabled: !entry
                    .get("disabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            };
            if entry.get("type").and_then(Value::as_str) == Some("secret") {
                secrets.push(item);
            } else {
                values.push(item);
            }
        }
    }
    plan.environments.push(PlannedEnvironment {
        name,
        values,
        secrets,
    });
    Ok(plan)
}

fn collection_name(root: &Value) -> String {
    root.get("info")
        .and_then(|info| info.get("name"))
        .and_then(Value::as_str)
        .map(|name| clean_display_name(name, "Postman collection"))
        .unwrap_or_else(|| "Postman collection".to_owned())
}

#[allow(clippy::too_many_arguments)]
fn parse_items(
    items: &[Value],
    prefix: &str,
    inherited_auth: Option<&Value>,
    plan: &mut ImportPlan,
    names: &mut NameRegistry,
    placeholders: &mut BTreeSet<String>,
    depth: usize,
) -> FerroResult<()> {
    if depth >= MAX_DEPTH {
        plan.warnings.push(ImportWarning::new(
            prefix,
            "Folders deeper than 32 levels were skipped",
        ));
        return Ok(());
    }
    for item in items {
        let raw_name = item
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Untitled");
        if let Some(children) = item.get("item").and_then(Value::as_array) {
            let name = clean_display_name(raw_name, "Folder");
            let folder = join(prefix, &name);
            if !plan.folders.contains(&folder) {
                plan.folders.push(folder.clone());
            }
            let auth = resolve_auth(item.get("auth"), inherited_auth);
            parse_items(
                children,
                &folder,
                auth,
                plan,
                names,
                placeholders,
                depth + 1,
            )?;
        } else {
            if plan.requests.len() >= MAX_REQUESTS {
                return Err(FerroError::new(
                    ErrorCode::InvalidInput,
                    "This collection contains more than 2000 requests",
                ));
            }
            let name = clean_display_name(raw_name, "Request");
            let name = names.unique(prefix, &name);
            let path = join(prefix, &name);
            let request_value = item.get("request");
            let request_object = request_value.filter(|request| request.is_object());
            let auth = resolve_auth(
                request_object
                    .and_then(|request| request.get("auth"))
                    .or_else(|| item.get("auth")),
                inherited_auth,
            );
            let request = match request_value {
                Some(Value::String(url)) => {
                    parse_url_request(url, item, auth, &path, plan, placeholders)
                }
                Some(request) if request.is_object() => {
                    parse_request(request, auth, &path, plan, placeholders)?
                }
                _ => parse_request(item, auth, &path, plan, placeholders)?,
            };
            plan.requests.push(PlannedRequest {
                folder: prefix.to_owned(),
                name,
                request,
            });
        }
    }
    Ok(())
}

fn resolve_auth<'a>(auth: Option<&'a Value>, inherited: Option<&'a Value>) -> Option<&'a Value> {
    match auth {
        Some(value) if value.get("type").and_then(Value::as_str) == Some("inherit") => inherited,
        Some(value) => Some(value),
        None => inherited,
    }
}

fn parse_request(
    item: &Value,
    auth: Option<&Value>,
    path: &str,
    plan: &mut ImportPlan,
    placeholders: &mut BTreeSet<String>,
) -> FerroResult<RequestFile> {
    let method = item
        .get("method")
        .and_then(Value::as_str)
        .map(parse_method)
        .unwrap_or_default();
    let (url, params) = postman_url(item.get("url"), placeholders);
    let headers = postman_headers(item.get("header"));
    let body = postman_body(item.get("body"), path, plan)?;
    let auth = postman_auth(auth, path, plan);
    let description = description_of(item);

    Ok(RequestFile {
        version: 1,
        transport: RequestTransport::Http,
        method,
        url,
        params,
        headers,
        auth,
        body,
        settings: Default::default(),
        description,
        extra: serde_json::Map::new(),
    })
}

/// Postman v2.0 shorthand where `request` is just the URL string.
fn parse_url_request(
    url: &str,
    item: &Value,
    auth: Option<&Value>,
    path: &str,
    plan: &mut ImportPlan,
    placeholders: &mut BTreeSet<String>,
) -> RequestFile {
    let value = Value::String(url.to_owned());
    let (url, params) = postman_url(Some(&value), placeholders);
    RequestFile {
        version: 1,
        transport: RequestTransport::Http,
        method: HttpMethod::Get,
        url,
        params,
        headers: Vec::new(),
        auth: postman_auth(auth, path, plan),
        body: RequestBody::None,
        settings: Default::default(),
        description: description_of(item),
        extra: serde_json::Map::new(),
    }
}

fn description_of(item: &Value) -> Option<String> {
    item.get("description")
        .and_then(|description| {
            description
                .as_str()
                .or_else(|| description.get("content").and_then(Value::as_str))
        })
        .map(str::to_owned)
}

fn parse_method(raw: &str) -> HttpMethod {
    match raw.to_ascii_uppercase().as_str() {
        "POST" => HttpMethod::Post,
        "PUT" => HttpMethod::Put,
        "PATCH" => HttpMethod::Patch,
        "DELETE" => HttpMethod::Delete,
        "HEAD" => HttpMethod::Head,
        "OPTIONS" => HttpMethod::Options,
        _ => HttpMethod::Get,
    }
}

fn postman_url(
    value: Option<&Value>,
    placeholders: &mut BTreeSet<String>,
) -> (String, Vec<KeyValuePair>) {
    let Some(value) = value else {
        return (String::new(), Vec::new());
    };
    let mut raw = match value {
        Value::String(text) => text.clone(),
        Value::Object(_) => value
            .get("raw")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| build_postman_url(value)),
        _ => String::new(),
    };
    let mut params = Vec::new();
    if let Some(query) = value.get("query").and_then(Value::as_array) {
        for entry in query {
            let Some(key) = entry.get("key").and_then(Value::as_str) else {
                continue;
            };
            if key.is_empty() {
                continue;
            }
            params.push(KeyValuePair {
                key: key.to_owned(),
                value: entry
                    .get("value")
                    .and_then(value_as_string)
                    .unwrap_or_default(),
                enabled: !entry
                    .get("disabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            });
        }
    }
    if let Some((base, query)) = raw.split_once('?') {
        let base = base.to_owned();
        let query = query.to_owned();
        if params.is_empty() {
            for pair in query.split('&').filter(|pair| !pair.is_empty()) {
                let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
                params.push(KeyValuePair {
                    key: key.to_owned(),
                    value: value.to_owned(),
                    enabled: true,
                });
            }
        }
        raw = base;
    }
    let raw = replace_path_variables(&raw, placeholders);
    (raw, params)
}

fn build_postman_url(value: &Value) -> String {
    let protocol = value
        .get("protocol")
        .and_then(Value::as_str)
        .unwrap_or("http");
    let host = match value.get("host") {
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join("."),
        Some(Value::String(host)) => host.clone(),
        _ => "localhost".to_owned(),
    };
    let path = match value.get("path") {
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|part| {
                part.as_str()
                    .map(str::to_owned)
                    .or_else(|| part.get("value").and_then(Value::as_str).map(str::to_owned))
            })
            .collect::<Vec<_>>()
            .join("/"),
        Some(Value::String(path)) => path.clone(),
        _ => String::new(),
    };
    if path.is_empty() {
        format!("{protocol}://{host}")
    } else {
        format!("{protocol}://{host}/{path}")
    }
}

fn replace_path_variables(raw: &str, placeholders: &mut BTreeSet<String>) -> String {
    let mut segments = Vec::new();
    for segment in raw.split('/') {
        if let Some(name) = segment.strip_prefix(':')
            && !name.is_empty()
        {
            let name = template_name(name);
            placeholders.insert(name.clone());
            segments.push(format!("{{{{{name}}}}}"));
            continue;
        }
        if segment.starts_with('{') && segment.ends_with('}') && segment.len() > 2 {
            let name = template_name(&segment[1..segment.len() - 1]);
            placeholders.insert(name.clone());
            segments.push(format!("{{{{{name}}}}}"));
            continue;
        }
        segments.push(segment.to_owned());
    }
    segments.join("/")
}

fn postman_headers(value: Option<&Value>) -> Vec<KeyValuePair> {
    let mut headers = Vec::new();
    for entry in value.and_then(Value::as_array).into_iter().flatten() {
        let Some(key) = entry.get("key").and_then(Value::as_str) else {
            continue;
        };
        if key.is_empty()
            || key.eq_ignore_ascii_case("host")
            || key.eq_ignore_ascii_case("content-length")
        {
            continue;
        }
        if key.eq_ignore_ascii_case("content-type") {
            continue;
        }
        headers.push(KeyValuePair {
            key: key.to_owned(),
            value: entry
                .get("value")
                .and_then(value_as_string)
                .unwrap_or_default(),
            enabled: !entry
                .get("disabled")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        });
    }
    headers
}

fn postman_body(
    value: Option<&Value>,
    path: &str,
    plan: &mut ImportPlan,
) -> FerroResult<RequestBody> {
    let Some(body) = value else {
        return Ok(RequestBody::None);
    };
    match body.get("mode").and_then(Value::as_str) {
        Some("raw") => {
            let raw = body.get("raw").and_then(Value::as_str).unwrap_or_default();
            if raw.is_empty() {
                return Ok(RequestBody::None);
            }
            let language = body
                .get("options")
                .and_then(|options| options.get("raw"))
                .and_then(|raw| raw.get("language"))
                .and_then(Value::as_str)
                .unwrap_or("text");
            Ok(match language {
                "json" => RequestBody::Json {
                    raw: raw.to_owned(),
                },
                "xml" => RequestBody::Xml {
                    raw: raw.to_owned(),
                },
                _ => RequestBody::Text {
                    raw: raw.to_owned(),
                },
            })
        }
        Some("urlencoded") => {
            let fields = body
                .get("urlencoded")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|field| {
                    let key = field.get("key").and_then(Value::as_str)?;
                    if key.is_empty() {
                        return None;
                    }
                    Some(KeyValuePair {
                        key: key.to_owned(),
                        value: field
                            .get("value")
                            .and_then(value_as_string)
                            .unwrap_or_default(),
                        enabled: !field
                            .get("disabled")
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                    })
                })
                .collect();
            Ok(RequestBody::FormUrlEncoded { fields })
        }
        Some("formdata") => {
            let fields = body
                .get("formdata")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|field| {
                    let key = field.get("key").and_then(Value::as_str)?;
                    if key.is_empty() {
                        return None;
                    }
                    let is_file = field.get("type").and_then(Value::as_str) == Some("file");
                    let file_path = if is_file {
                        file_source(field.get("src"))
                    } else {
                        None
                    };
                    if is_file {
                        plan.warnings.push(ImportWarning::new(
                            path,
                            "A file part was imported without a workspace file. Attach it before sending.",
                        ));
                    }
                    Some(MultipartField {
                        key: key.to_owned(),
                        value: field
                            .get("value")
                            .and_then(value_as_string)
                            .unwrap_or_default(),
                        enabled: !field
                            .get("disabled")
                            .and_then(Value::as_bool)
                            .unwrap_or(false)
                            && !is_file,
                        kind: if is_file {
                            MultipartFieldKind::File
                        } else {
                            MultipartFieldKind::Text
                        },
                        file_path,
                    })
                })
                .collect();
            Ok(RequestBody::Multipart { fields })
        }
        Some("graphql") => {
            let graphql = body.get("graphql").cloned().unwrap_or(Value::Null);
            let query = graphql
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let variables = graphql_variables(graphql.get("variables"));
            let operation_name = graphql
                .get("operationName")
                .or_else(|| graphql.get("operation_name"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            if query.trim().is_empty()
                && variables.trim().is_empty()
                && operation_name.trim().is_empty()
            {
                return Ok(RequestBody::None);
            }
            Ok(RequestBody::Graphql {
                query,
                variables,
                operation_name,
            })
        }
        Some("file") => {
            plan.warnings.push(ImportWarning::new(
                path,
                "A binary file body was skipped because Postman stores an absolute path.",
            ));
            Ok(RequestBody::None)
        }
        _ => Ok(RequestBody::None),
    }
}

fn file_source(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(path)) => safe_relative_file(path),
        Some(Value::Array(paths)) => paths
            .first()
            .and_then(Value::as_str)
            .and_then(safe_relative_file),
        _ => None,
    }
}

fn graphql_variables(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) if text.trim().is_empty() => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => serde_json::to_string(other).unwrap_or_default(),
    }
}

fn postman_auth(value: Option<&Value>, path: &str, plan: &mut ImportPlan) -> AuthConfig {
    let Some(auth) = value else {
        return AuthConfig::None;
    };
    let kind = auth.get("type").and_then(Value::as_str).unwrap_or("none");
    let fields = auth.get(kind).and_then(Value::as_array);
    let field = |name: &str| -> Option<String> {
        fields?
            .iter()
            .find(|entry| entry.get("key").and_then(Value::as_str) == Some(name))
            .and_then(|entry| entry.get("value"))
            .and_then(value_as_string)
    };
    match kind {
        "noauth" | "inherit" | "none" => AuthConfig::None,
        "bearer" => AuthConfig::Bearer {
            token: field("token").unwrap_or_default(),
        },
        "basic" => AuthConfig::Basic {
            username: field("username").unwrap_or_default(),
            password: field("password").unwrap_or_default(),
        },
        "apikey" => AuthConfig::ApiKey {
            key: field("key").unwrap_or_default(),
            value: field("value").unwrap_or_default(),
            location: if field("in").as_deref() == Some("query") {
                ApiKeyLocation::Query
            } else {
                ApiKeyLocation::Header
            },
        },
        other => {
            plan.warnings.push(ImportWarning::new(
                path,
                format!("Unsupported Postman auth type: {other}"),
            ));
            AuthConfig::None
        }
    }
}

fn value_as_string(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        Value::Null => None,
        other => Some(other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{parse_collection, parse_environment};
    use crate::models::request::{AuthConfig, HttpMethod, RequestBody};

    #[test]
    fn parses_folders_auth_and_bodies() {
        let collection = json!({
            "info": {
                "name": "Demo API",
                "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
            },
            "auth": { "type": "bearer", "bearer": [{ "key": "token", "value": "{{token}}" }] },
            "variables": [{ "key": "token", "value": "abc" }],
            "item": [{
                "name": "Users",
                "item": [{
                    "name": "List users",
                    "request": {
                        "method": "GET",
                        "url": {
                            "raw": "https://api.example.test/users/:id?active=true",
                            "query": [{ "key": "active", "value": "true" }]
                        },
                        "body": {
                            "mode": "raw",
                            "raw": "{\"name\":\"Ada\"}",
                            "options": { "raw": { "language": "json" } }
                        }
                    }
                }]
            }]
        });
        let plan = parse_collection(&collection).expect("parse");
        assert_eq!(plan.requests.len(), 1);
        let request = &plan.requests[0];
        assert_eq!(request.folder, "Users");
        assert_eq!(request.name, "List users");
        assert_eq!(request.request.url, "https://api.example.test/users/{{id}}");
        assert!(matches!(request.request.auth, AuthConfig::Bearer { .. }));
        assert!(matches!(request.request.body, RequestBody::Json { .. }));
        assert_eq!(request.request.params.len(), 1);
        assert!(
            plan.environments[0]
                .values
                .iter()
                .any(|value| value.key == "id")
        );
    }

    #[test]
    fn splits_secret_environment_values() {
        let environment = json!({
            "name": "Staging",
            "values": [
                { "key": "baseUrl", "value": "https://staging.test" },
                { "key": "token", "value": "secret", "type": "secret" }
            ]
        });
        let plan = parse_environment(&environment).expect("parse");
        assert_eq!(plan.environments.len(), 1);
        assert_eq!(plan.environments[0].values.len(), 1);
        assert_eq!(plan.environments[0].secrets.len(), 1);
    }

    #[test]
    fn parses_string_form_requests_as_get_with_outer_auth() {
        let collection = json!({
            "info": { "name": "Demo" },
            "item": [{
                "name": "200 ok",
                "auth": { "type": "bearer", "bearer": [{ "key": "token", "value": "{{token}}" }] },
                "request": "https://example.test/status/200?active=true"
            }, {
                "name": "Status",
                "auth": { "type": "basic", "basic": [{ "key": "username", "value": "ada" }] },
                "item": [{
                    "name": "400 bad request",
                    "request": "https://example.test/status/400"
                }]
            }]
        });
        let plan = parse_collection(&collection).expect("parse");
        assert_eq!(plan.requests.len(), 2);

        let request = &plan.requests[0];
        assert_eq!(request.name, "200 ok");
        assert_eq!(request.request.method, HttpMethod::Get);
        assert_eq!(request.request.url, "https://example.test/status/200");
        assert_eq!(request.request.params.len(), 1);
        assert_eq!(request.request.params[0].key, "active");
        assert!(matches!(request.request.auth, AuthConfig::Bearer { .. }));

        let nested = &plan.requests[1];
        assert_eq!(nested.folder, "Status");
        assert_eq!(nested.name, "400 bad request");
        assert_eq!(nested.request.method, HttpMethod::Get);
        assert_eq!(nested.request.url, "https://example.test/status/400");
        assert!(matches!(nested.request.auth, AuthConfig::Basic { .. }));
    }

    #[test]
    fn renames_duplicate_requests_in_one_folder() {
        let collection = json!({
            "info": { "name": "Demo" },
            "item": [
                { "name": "Ping", "request": { "method": "GET", "url": "https://example.test/ping" } },
                { "name": "Ping", "request": { "method": "GET", "url": "https://example.test/ping2" } }
            ]
        });
        let plan = parse_collection(&collection).expect("parse");
        assert_eq!(plan.requests[0].name, "Ping");
        assert_eq!(plan.requests[1].name, "Ping (2)");
    }

    #[test]
    fn maps_graphql_bodies_to_native_requests() {
        let collection = json!({
            "info": { "name": "Demo" },
            "item": [{
                "name": "String variables",
                "request": {
                    "method": "POST",
                    "url": "https://example.test/graphql",
                    "body": {
                        "mode": "graphql",
                        "graphql": {
                            "query": "query { ping }",
                            "variables": "{\"id\":1}",
                            "operationName": "Ping"
                        }
                    }
                }
            }, {
                "name": "Object variables",
                "request": {
                    "method": "POST",
                    "url": "https://example.test/graphql",
                    "body": {
                        "mode": "graphql",
                        "graphql": {
                            "query": "query($id: ID!) { user(id: $id) { id } }",
                            "variables": { "id": 1 }
                        }
                    }
                }
            }, {
                "name": "Empty",
                "request": {
                    "method": "POST",
                    "url": "https://example.test/graphql",
                    "body": { "mode": "graphql", "graphql": {} }
                }
            }]
        });
        let plan = parse_collection(&collection).expect("parse");
        assert_eq!(
            plan.requests[0].request.body,
            RequestBody::Graphql {
                query: "query { ping }".to_owned(),
                variables: "{\"id\":1}".to_owned(),
                operation_name: "Ping".to_owned(),
            }
        );
        assert_eq!(
            plan.requests[1].request.body,
            RequestBody::Graphql {
                query: "query($id: ID!) { user(id: $id) { id } }".to_owned(),
                variables: "{\"id\":1}".to_owned(),
                operation_name: String::new(),
            }
        );
        assert_eq!(plan.requests[2].request.body, RequestBody::None);
    }
}
