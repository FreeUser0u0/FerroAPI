//! OpenAPI 3.x and Swagger 2.0 import.

use std::collections::{BTreeSet, HashSet};

use serde_json::Value;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::environment::EnvironmentValue;
use crate::models::import::{
    ImportFormat, ImportPlan, ImportWarning, PlannedEnvironment, PlannedRequest,
};
use crate::models::request::{
    ApiKeyLocation, AuthConfig, HttpMethod, KeyValuePair, MultipartField, MultipartFieldKind,
    RequestBody, RequestFile, RequestTransport,
};

use super::naming::{NameRegistry, clean_display_name, template_name};

const MAX_REQUESTS: usize = 2000;
const MAX_SAMPLE_DEPTH: usize = 8;
const METHODS: [(&str, HttpMethod); 7] = [
    ("get", HttpMethod::Get),
    ("post", HttpMethod::Post),
    ("put", HttpMethod::Put),
    ("patch", HttpMethod::Patch),
    ("delete", HttpMethod::Delete),
    ("head", HttpMethod::Head),
    ("options", HttpMethod::Options),
];

pub fn parse_document(root: &Value, format: ImportFormat) -> FerroResult<ImportPlan> {
    let title = root
        .pointer("/info/title")
        .and_then(Value::as_str)
        .unwrap_or("OpenAPI import");
    let source_name = clean_display_name(title, "OpenAPI import");
    let mut plan = ImportPlan::new(format, source_name);
    let mut names = NameRegistry::default();
    let mut environment = PlannedEnvironment {
        name: plan.source_name.clone(),
        values: Vec::new(),
        secrets: Vec::new(),
    };
    let mut known = HashSet::new();

    let base = match format {
        ImportFormat::Swagger => swagger_base_url(root).map(|url| (url, String::new())),
        _ => openapi_base_url(root),
    };
    let (base_url, base_path) = match base {
        Some(parts) => parts,
        None => {
            plan.warnings.push(ImportWarning::new(
                "",
                "No server URL was found. Set the baseUrl variable before sending.",
            ));
            ("http://localhost".to_owned(), String::new())
        }
    };
    add_environment_value(&mut environment, &mut known, "baseUrl", &base_url);

    let schemes = security_schemes(root, format);
    let global_security = root.get("security");
    let mut used_placeholder = BTreeSet::new();
    let mut folder_set = HashSet::new();

    let Some(paths) = root.get("paths") else {
        return Err(FerroError::new(
            ErrorCode::Parse,
            "The document does not contain any paths",
        ));
    };
    let Some(paths) = paths.as_object() else {
        return Err(
            FerroError::new(ErrorCode::Parse, "Malformed OpenAPI document")
                .with_detail("paths must be an object"),
        );
    };
    for (path, item) in paths {
        let Some(item_object) = item.as_object() else {
            return Err(
                FerroError::new(ErrorCode::Parse, "Malformed OpenAPI document")
                    .with_detail(format!("The path item {path} must be an object")),
            );
        };
        if let Some(parameters) = item_object.get("parameters") {
            validate_parameters(parameters, path)?;
        }
        let path_parameters = item_object
            .get("parameters")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        for (method_name, method) in METHODS {
            let Some(operation) = item_object.get(method_name) else {
                continue;
            };
            if !operation.is_object() {
                return Err(
                    FerroError::new(ErrorCode::Parse, "Malformed OpenAPI document")
                        .with_detail(format!("{method_name} {path} must be an object")),
                );
            }
            if let Some(parameters) = operation.get("parameters") {
                validate_parameters(parameters, path)?;
            }
            if let Some(body) = operation.get("requestBody")
                && !body.is_object()
            {
                return Err(
                    FerroError::new(ErrorCode::Parse, "Malformed OpenAPI document").with_detail(
                        format!("{method_name} {path} requestBody must be an object"),
                    ),
                );
            }
            if plan.requests.len() >= MAX_REQUESTS {
                return Err(FerroError::new(
                    ErrorCode::InvalidInput,
                    "This document contains more than 2000 requests",
                ));
            }
            let tag = operation
                .get("tags")
                .and_then(Value::as_array)
                .and_then(|tags| tags.first())
                .and_then(Value::as_str)
                .unwrap_or("Default");
            let folder = clean_display_name(tag, "Default");
            if folder_set.insert(folder.to_lowercase()) {
                plan.folders.push(folder.clone());
            }

            let parameters = merged_parameters(path_parameters, operation);
            let (url, path_values) = operation_url(path, &parameters, &base_path);
            for (name, value) in path_values {
                add_environment_value(&mut environment, &mut known, &name, &value);
            }
            let params = query_parameters(&parameters);
            let headers = header_parameters(&parameters);
            let body = request_body(root, operation, format, &url, &mut plan)?;
            let security = operation.get("security").or(global_security);
            let auth = security_auth(schemes, security, &url, &mut plan, &mut used_placeholder);
            for placeholder in &used_placeholder {
                add_environment_value(&mut environment, &mut known, placeholder, "");
            }
            let raw_name = operation
                .get("summary")
                .and_then(Value::as_str)
                .filter(|summary| !summary.trim().is_empty())
                .or_else(|| operation.get("operationId").and_then(Value::as_str))
                .map(str::to_owned)
                .unwrap_or_else(|| format!("{method_name} {path}"));
            let name = names.unique(&folder, &clean_display_name(&raw_name, "Request"));
            let request = RequestFile {
                version: 1,
                transport: RequestTransport::Http,
                method,
                url,
                params,
                headers,
                auth,
                body,
                settings: Default::default(),
                description: operation
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                extra: serde_json::Map::new(),
            };
            plan.requests.push(PlannedRequest {
                folder: folder.clone(),
                name,
                request,
            });
        }
    }

    if !environment.values.is_empty() || !environment.secrets.is_empty() {
        plan.environments.push(environment);
    }
    Ok(plan)
}

fn validate_parameters(value: &Value, path: &str) -> FerroResult<()> {
    let Some(parameters) = value.as_array() else {
        return Err(
            FerroError::new(ErrorCode::Parse, "Malformed OpenAPI document")
                .with_detail(format!("parameters for {path} must be an array")),
        );
    };
    if parameters.iter().any(|parameter| !parameter.is_object()) {
        return Err(
            FerroError::new(ErrorCode::Parse, "Malformed OpenAPI document")
                .with_detail(format!("parameters for {path} must be objects")),
        );
    }
    Ok(())
}

fn add_environment_value(
    environment: &mut PlannedEnvironment,
    known: &mut HashSet<String>,
    key: &str,
    value: &str,
) {
    if known.insert(key.to_owned()) {
        environment.values.push(EnvironmentValue {
            key: key.to_owned(),
            value: value.to_owned(),
            enabled: true,
        });
    }
}

fn openapi_base_url(root: &Value) -> Option<(String, String)> {
    let server = root.get("servers").and_then(Value::as_array)?.first()?;
    let mut url = server.get("url").and_then(Value::as_str)?.to_owned();
    if let Some(variables) = server.get("variables").and_then(Value::as_object) {
        for (name, variable) in variables {
            let value = variable
                .get("default")
                .and_then(Value::as_str)
                .unwrap_or("");
            url = url.replace(&format!("{{{name}}}"), value);
        }
    }
    if url.starts_with('/') {
        url = format!("http://localhost{url}");
    }
    Some(split_base_url(&url))
}

/// Split a server URL into the environment origin and the base path that every
/// operation path is joined onto. Keeping the path with the request preserves
/// prefixes such as `/api/v3` that would otherwise be dropped.
fn split_base_url(url: &str) -> (String, String) {
    let trimmed = url.trim_end_matches('/');
    let Some(scheme_end) = trimmed.find("://") else {
        return (trimmed.to_owned(), String::new());
    };
    let authority_start = scheme_end + 3;
    let Some(offset) = trimmed[authority_start..].find(['/', '?', '#']) else {
        return (trimmed.to_owned(), String::new());
    };
    let split = authority_start + offset;
    let origin = trimmed[..split].trim_end_matches('/').to_owned();
    let rest = &trimmed[split..];
    let path_end = rest.find(['?', '#']).unwrap_or(rest.len());
    let path = rest[..path_end].trim_end_matches('/').to_owned();
    (origin, path)
}

fn swagger_base_url(root: &Value) -> Option<String> {
    let host = root.get("host").and_then(Value::as_str)?;
    let scheme = root
        .get("schemes")
        .and_then(Value::as_array)
        .and_then(|schemes| schemes.first())
        .and_then(Value::as_str)
        .unwrap_or("https");
    let base_path = root
        .get("basePath")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim_end_matches('/');
    Some(format!("{scheme}://{host}{base_path}"))
}

fn merged_parameters<'a>(path: &'a [Value], operation: &'a Value) -> Vec<&'a Value> {
    let mut result: Vec<&Value> = Vec::new();
    let mut seen = HashSet::new();
    for parameter in path {
        let key = parameter_key(parameter);
        if seen.insert(key) {
            result.push(parameter);
        }
    }
    for parameter in operation
        .get("parameters")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let key = parameter_key(parameter);
        if seen.insert(key.clone()) {
            result.push(parameter);
        } else if let Some(existing) = result
            .iter_mut()
            .find(|existing| parameter_key(existing) == key)
        {
            *existing = parameter;
        }
    }
    result
}

fn parameter_key(parameter: &Value) -> String {
    format!(
        "{}/{}",
        parameter.get("name").and_then(Value::as_str).unwrap_or(""),
        parameter.get("in").and_then(Value::as_str).unwrap_or("")
    )
}

fn operation_url(
    path: &str,
    parameters: &[&Value],
    base_path: &str,
) -> (String, Vec<(String, String)>) {
    let mut templated = path.to_owned();
    let mut values = Vec::new();
    for parameter in parameters {
        if parameter.get("in").and_then(Value::as_str) != Some("path") {
            continue;
        }
        let Some(name) = parameter.get("name").and_then(Value::as_str) else {
            continue;
        };
        let template = template_name(name);
        templated = templated.replace(&format!("{{{name}}}"), &format!("{{{{{template}}}}}"));
        values.push((template, sample_string(parameter)));
    }
    let path = templated.trim_start_matches('/');
    let prefix = base_path.trim_matches('/');
    let combined = match (prefix.is_empty(), path.is_empty()) {
        (true, true) => String::new(),
        (true, false) => path.to_owned(),
        (false, true) => prefix.to_owned(),
        (false, false) => format!("{prefix}/{path}"),
    };
    let url = if combined.is_empty() {
        "{{baseUrl}}".to_owned()
    } else {
        format!("{{{{baseUrl}}}}/{combined}")
    };
    (url, values)
}

fn query_parameters(parameters: &[&Value]) -> Vec<KeyValuePair> {
    parameters
        .iter()
        .filter(|parameter| parameter.get("in").and_then(Value::as_str) == Some("query"))
        .filter_map(|parameter| {
            let key = parameter.get("name").and_then(Value::as_str)?;
            Some(KeyValuePair {
                key: key.to_owned(),
                value: sample_string(parameter),
                enabled: parameter
                    .get("required")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            })
        })
        .collect()
}

fn header_parameters(parameters: &[&Value]) -> Vec<KeyValuePair> {
    parameters
        .iter()
        .filter(|parameter| parameter.get("in").and_then(Value::as_str) == Some("header"))
        .filter_map(|parameter| {
            let key = parameter.get("name").and_then(Value::as_str)?;
            Some(KeyValuePair {
                key: key.to_owned(),
                value: sample_string(parameter),
                enabled: parameter
                    .get("required")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            })
        })
        .collect()
}

fn sample_string(parameter: &Value) -> String {
    parameter
        .get("example")
        .and_then(value_as_string)
        .or_else(|| parameter.get("default").and_then(value_as_string))
        .or_else(|| {
            parameter
                .pointer("/schema/example")
                .and_then(value_as_string)
        })
        .or_else(|| {
            parameter
                .pointer("/schema/default")
                .and_then(value_as_string)
        })
        .or_else(|| {
            parameter
                .pointer("/schema/enum/0")
                .and_then(value_as_string)
        })
        .unwrap_or_default()
}

fn request_body(
    root: &Value,
    operation: &Value,
    format: ImportFormat,
    path: &str,
    plan: &mut ImportPlan,
) -> FerroResult<RequestBody> {
    if format == ImportFormat::Swagger {
        return swagger_body(root, operation, path, plan);
    }
    let Some(content) = operation
        .pointer("/requestBody/content")
        .and_then(Value::as_object)
    else {
        return Ok(RequestBody::None);
    };
    let media = [
        "application/json",
        "application/x-www-form-urlencoded",
        "multipart/form-data",
    ]
    .iter()
    .find_map(|name| content.get(*name).map(|media| (*name, media)))
    .or_else(|| {
        content
            .iter()
            .next()
            .map(|(name, media)| (name.as_str(), media))
    });
    let Some((content_type, media)) = media else {
        return Ok(RequestBody::None);
    };
    let Some(schema) = media.get("schema") else {
        return Ok(RequestBody::None);
    };
    match content_type {
        name if name.contains("json") => {
            let sample = sample_from_schema(root, schema, 0, &mut HashSet::new());
            Ok(RequestBody::Json {
                raw: serde_json::to_string_pretty(&sample).unwrap_or_default(),
            })
        }
        "application/x-www-form-urlencoded" => Ok(RequestBody::FormUrlEncoded {
            fields: form_fields(root, schema),
        }),
        "multipart/form-data" => {
            let fields = multipart_fields(root, schema, path, plan);
            Ok(RequestBody::Multipart { fields })
        }
        name if name.contains("xml") => {
            let sample = sample_from_schema(root, schema, 0, &mut HashSet::new());
            Ok(RequestBody::Xml {
                raw: serde_json::to_string_pretty(&sample).unwrap_or_default(),
            })
        }
        _ => {
            plan.warnings.push(ImportWarning::new(
                path,
                format!("The request body content type {content_type} was imported as text."),
            ));
            Ok(RequestBody::Text { raw: String::new() })
        }
    }
}

fn form_fields(root: &Value, schema: &Value) -> Vec<KeyValuePair> {
    let resolved = resolve_schema(root, schema, &mut HashSet::new());
    let required = string_set(resolved.get("required"));
    resolved
        .get("properties")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .map(|(name, property)| KeyValuePair {
            key: name.clone(),
            value: sample_string(property),
            enabled: required.contains(name),
        })
        .collect()
}

fn multipart_fields(
    root: &Value,
    schema: &Value,
    path: &str,
    plan: &mut ImportPlan,
) -> Vec<MultipartField> {
    let resolved = resolve_schema(root, schema, &mut HashSet::new());
    let required = string_set(resolved.get("required"));
    let mut fields = Vec::new();
    for (name, property) in resolved
        .get("properties")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
    {
        let resolved_property = resolve_schema(root, property, &mut HashSet::new());
        let is_binary = resolved_property.get("format").and_then(Value::as_str) == Some("binary");
        if is_binary {
            plan.warnings.push(ImportWarning::new(
                path,
                format!("The multipart file part {name} needs a workspace file."),
            ));
        }
        fields.push(MultipartField {
            key: name.clone(),
            value: if is_binary {
                String::new()
            } else {
                sample_string(property)
            },
            enabled: required.contains(name) && !is_binary,
            kind: if is_binary {
                MultipartFieldKind::File
            } else {
                MultipartFieldKind::Text
            },
            file_path: None,
        });
    }
    fields
}

fn swagger_body(
    root: &Value,
    operation: &Value,
    path: &str,
    plan: &mut ImportPlan,
) -> FerroResult<RequestBody> {
    let parameters = operation
        .get("parameters")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    if let Some(body) = parameters
        .iter()
        .find(|parameter| parameter.get("in").and_then(Value::as_str) == Some("body"))
    {
        let Some(schema) = body.get("schema") else {
            return Ok(RequestBody::None);
        };
        let sample = sample_from_schema(root, schema, 0, &mut HashSet::new());
        return Ok(RequestBody::Json {
            raw: serde_json::to_string_pretty(&sample).unwrap_or_default(),
        });
    }
    let form: Vec<&Value> = parameters
        .iter()
        .filter(|parameter| parameter.get("in").and_then(Value::as_str) == Some("formData"))
        .collect();
    if form.is_empty() {
        return Ok(RequestBody::None);
    }
    let consumes = operation
        .get("consumes")
        .or_else(|| root.get("consumes"))
        .and_then(Value::as_array)
        .and_then(|values| values.first())
        .and_then(Value::as_str)
        .unwrap_or("application/x-www-form-urlencoded");
    if consumes.contains("multipart") {
        let mut fields = Vec::new();
        for parameter in form {
            let Some(name) = parameter.get("name").and_then(Value::as_str) else {
                continue;
            };
            let is_file = parameter.get("type").and_then(Value::as_str) == Some("file");
            if is_file {
                plan.warnings.push(ImportWarning::new(
                    path,
                    format!("The multipart file part {name} needs a workspace file."),
                ));
            }
            fields.push(MultipartField {
                key: name.to_owned(),
                value: sample_string(parameter),
                enabled: parameter
                    .get("required")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                    && !is_file,
                kind: if is_file {
                    MultipartFieldKind::File
                } else {
                    MultipartFieldKind::Text
                },
                file_path: None,
            });
        }
        Ok(RequestBody::Multipart { fields })
    } else {
        Ok(RequestBody::FormUrlEncoded {
            fields: form
                .iter()
                .filter_map(|parameter| {
                    let name = parameter.get("name").and_then(Value::as_str)?;
                    Some(KeyValuePair {
                        key: name.to_owned(),
                        value: sample_string(parameter),
                        enabled: parameter
                            .get("required")
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                    })
                })
                .collect(),
        })
    }
}

fn security_schemes(root: &Value, format: ImportFormat) -> Option<&serde_json::Map<String, Value>> {
    let pointer = if format == ImportFormat::Swagger {
        "/securityDefinitions"
    } else {
        "/components/securitySchemes"
    };
    root.pointer(pointer).and_then(Value::as_object)
}

fn security_auth(
    schemes: Option<&serde_json::Map<String, Value>>,
    security: Option<&Value>,
    path: &str,
    plan: &mut ImportPlan,
    placeholders: &mut BTreeSet<String>,
) -> AuthConfig {
    let Some(requirement) = security
        .and_then(Value::as_array)
        .and_then(|requirements| requirements.first())
        .and_then(Value::as_object)
    else {
        return AuthConfig::None;
    };
    let Some((scheme_name, _)) = requirement.iter().next() else {
        return AuthConfig::None;
    };
    let Some(scheme) = schemes.and_then(|schemes| schemes.get(scheme_name)) else {
        plan.warnings.push(ImportWarning::new(
            path,
            format!("The security scheme {scheme_name} is not defined."),
        ));
        return AuthConfig::None;
    };
    let kind = scheme.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "http" => match scheme.get("scheme").and_then(Value::as_str) {
            Some("bearer") => {
                placeholders.insert("token".to_owned());
                AuthConfig::Bearer {
                    token: "{{token}}".to_owned(),
                }
            }
            Some("basic") => {
                placeholders.insert("username".to_owned());
                placeholders.insert("password".to_owned());
                AuthConfig::Basic {
                    username: "{{username}}".to_owned(),
                    password: "{{password}}".to_owned(),
                }
            }
            _ => AuthConfig::None,
        },
        "basic" => {
            placeholders.insert("username".to_owned());
            placeholders.insert("password".to_owned());
            AuthConfig::Basic {
                username: "{{username}}".to_owned(),
                password: "{{password}}".to_owned(),
            }
        }
        "apiKey" => {
            let key = scheme
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("apiKey")
                .to_owned();
            let placeholder = "apiKey".to_owned();
            placeholders.insert(placeholder.clone());
            AuthConfig::ApiKey {
                key,
                value: format!("{{{{{placeholder}}}}}"),
                location: if scheme.get("in").and_then(Value::as_str) == Some("query") {
                    ApiKeyLocation::Query
                } else {
                    ApiKeyLocation::Header
                },
            }
        }
        "oauth2" | "openIdConnect" => {
            placeholders.insert("token".to_owned());
            plan.warnings.push(ImportWarning::new(
                path,
                format!("The {kind} scheme was imported as a bearer token placeholder."),
            ));
            AuthConfig::Bearer {
                token: "{{token}}".to_owned(),
            }
        }
        _ => {
            plan.warnings.push(ImportWarning::new(
                path,
                format!("Unsupported security scheme type: {kind}"),
            ));
            AuthConfig::None
        }
    }
}

fn sample_from_schema(
    root: &Value,
    schema: &Value,
    depth: usize,
    seen: &mut HashSet<String>,
) -> Value {
    if depth >= MAX_SAMPLE_DEPTH {
        return Value::Null;
    }
    if let Some(reference) = schema.get("$ref").and_then(Value::as_str) {
        if !seen.insert(reference.to_owned()) {
            return Value::Null;
        }
        let pointer = reference.trim_start_matches('#');
        let value = root
            .pointer(pointer)
            .map(|resolved| sample_from_schema(root, resolved, depth + 1, seen))
            .unwrap_or(Value::Null);
        seen.remove(reference);
        return value;
    }
    if let Some(value) = schema.get("example") {
        return value.clone();
    }
    if let Some(value) = schema.get("default") {
        return value.clone();
    }
    if let Some(value) = schema
        .get("enum")
        .and_then(Value::as_array)
        .and_then(|values| values.first())
    {
        return value.clone();
    }
    if let Some(all_of) = schema.get("allOf").and_then(Value::as_array) {
        let mut merged = serde_json::Map::new();
        for part in all_of {
            if let Value::Object(sample) = sample_from_schema(root, part, depth + 1, seen) {
                merged.extend(sample);
            }
        }
        return Value::Object(merged);
    }
    if let Some(first) = schema
        .get("oneOf")
        .or_else(|| schema.get("anyOf"))
        .and_then(Value::as_array)
        .and_then(|values| values.first())
    {
        return sample_from_schema(root, first, depth + 1, seen);
    }
    let kind = schema.get("type").and_then(Value::as_str).or_else(|| {
        if schema.get("properties").is_some() {
            Some("object")
        } else if schema.get("items").is_some() {
            Some("array")
        } else {
            None
        }
    });
    match kind {
        Some("object") => {
            let mut object = serde_json::Map::new();
            if let Some(properties) = schema.get("properties").and_then(Value::as_object) {
                for (name, property) in properties {
                    object.insert(
                        name.clone(),
                        sample_from_schema(root, property, depth + 1, seen),
                    );
                }
            }
            Value::Object(object)
        }
        Some("array") => {
            let item = schema
                .get("items")
                .map(|items| sample_from_schema(root, items, depth + 1, seen))
                .unwrap_or(Value::Null);
            Value::Array(vec![item])
        }
        Some("integer") => Value::from(0),
        Some("number") => Value::from(0.0),
        Some("boolean") => Value::Bool(false),
        Some("string") => Value::String(match schema.get("format").and_then(Value::as_str) {
            Some("date-time") => "2024-01-01T00:00:00Z".to_owned(),
            Some("date") => "2024-01-01".to_owned(),
            Some("uuid") => "00000000-0000-0000-0000-000000000000".to_owned(),
            Some("email") => "user@example.com".to_owned(),
            Some("uri") => "https://example.com".to_owned(),
            _ => String::new(),
        }),
        _ => Value::Null,
    }
}

fn resolve_schema(root: &Value, schema: &Value, seen: &mut HashSet<String>) -> Value {
    let Some(reference) = schema.get("$ref").and_then(Value::as_str) else {
        return schema.clone();
    };
    if !seen.insert(reference.to_owned()) {
        return Value::Null;
    }
    let pointer = reference.trim_start_matches('#');
    let resolved = root.pointer(pointer).cloned().unwrap_or(Value::Null);
    seen.remove(reference);
    resolved
}

fn string_set(value: Option<&Value>) -> HashSet<String> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn value_as_string(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::parse_document;
    use crate::error::ErrorCode;
    use crate::models::import::ImportFormat;
    use crate::models::request::{AuthConfig, RequestBody};

    fn document() -> serde_json::Value {
        json!({
            "openapi": "3.0.0",
            "info": { "title": "Demo API" },
            "servers": [{ "url": "https://api.example.test/v1" }],
            "components": {
                "securitySchemes": {
                    "bearerAuth": { "type": "http", "scheme": "bearer" }
                },
                "schemas": {
                    "User": {
                        "type": "object",
                        "required": ["name"],
                        "properties": {
                            "name": { "type": "string" },
                            "age": { "type": "integer" }
                        }
                    }
                }
            },
            "security": [{ "bearerAuth": [] }],
            "paths": {
                "/users/{id}": {
                    "get": {
                        "tags": ["Users"],
                        "summary": "Get user",
                        "parameters": [
                            { "name": "id", "in": "path", "required": true, "example": "42" },
                            { "name": "expand", "in": "query", "schema": { "type": "string" } }
                        ]
                    },
                    "put": {
                        "tags": ["Users"],
                        "summary": "Update user",
                        "parameters": [{ "name": "id", "in": "path", "required": true, "example": "42" }],
                        "requestBody": {
                            "content": {
                                "application/json": {
                                    "schema": { "$ref": "#/components/schemas/User" }
                                }
                            }
                        }
                    }
                }
            }
        })
    }

    #[test]
    fn parses_paths_parameters_and_json_bodies() {
        let plan = parse_document(&document(), ImportFormat::OpenApi).expect("parse");
        assert_eq!(plan.requests.len(), 2);
        assert_eq!(plan.folders, vec!["Users"]);
        let get = &plan.requests[0].request;
        assert_eq!(get.url, "{{baseUrl}}/v1/users/{{id}}");
        assert_eq!(get.params.len(), 1);
        assert!(!get.params[0].enabled);
        assert!(matches!(get.auth, AuthConfig::Bearer { .. }));
        let put = &plan.requests[1].request;
        let RequestBody::Json { raw } = &put.body else {
            panic!("expected a JSON body");
        };
        assert!(raw.contains("\"name\""));
        let environment = &plan.environments[0];
        assert!(
            environment
                .values
                .iter()
                .any(|value| value.key == "baseUrl" && value.value == "https://api.example.test")
        );
        assert!(
            environment
                .values
                .iter()
                .any(|value| value.key == "id" && value.value == "42")
        );
        assert!(environment.values.iter().any(|value| value.key == "token"));
    }

    #[test]
    fn rejects_malformed_path_items_operations_and_parameters() {
        let cases = [
            (
                json!({
                    "openapi": "3.0.0",
                    "paths": { "/x": "not-an-object" }
                }),
                "path item",
            ),
            (
                json!({
                    "openapi": "3.0.0",
                    "paths": { "/x": { "get": "not-an-object" } }
                }),
                "operation",
            ),
            (
                json!({
                    "openapi": "3.0.0",
                    "paths": { "/x": { "get": { "parameters": "not-an-array" } } }
                }),
                "parameters array",
            ),
            (
                json!({
                    "openapi": "3.0.0",
                    "paths": { "/x": { "parameters": ["not-an-object"], "get": {} } }
                }),
                "parameters object",
            ),
            (
                json!({
                    "openapi": "3.0.0",
                    "paths": { "/x": { "get": { "requestBody": "not-an-object" } } }
                }),
                "requestBody",
            ),
            (
                json!({
                    "swagger": "2.0",
                    "paths": []
                }),
                "paths array",
            ),
        ];
        for (document, label) in cases {
            let error = parse_document(&document, ImportFormat::OpenApi)
                .expect_err(&format!("{label} must be rejected"));
            assert_eq!(error.code, ErrorCode::Parse, "{label}");
            assert!(
                error.detail.is_some(),
                "{label} should include a bounded detail"
            );
        }
    }
}
