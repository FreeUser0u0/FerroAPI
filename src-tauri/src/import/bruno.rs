//! Bruno collection import.
//!
//! A Bruno collection is a folder of `.bru` files: `collection.bru` holds
//! collection-wide headers and auth, each subfolder may hold `folder.bru`, and
//! `environments/*.bru` holds environment variables. A single `.bru` file can
//! also be imported as one request or one environment.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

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
use crate::storage::io_error;

use super::MAX_IMPORT_BYTES;
use super::naming::{NameRegistry, clean_display_name, safe_relative_file, template_name};

const MAX_REQUESTS: usize = 2000;
const MAX_DEPTH: usize = 32;
const MAX_ENTRIES: usize = 5000;

const METHOD_BLOCKS: [&str; 9] = [
    "get", "post", "put", "patch", "delete", "head", "options", "trace", "connect",
];

const RAW_BLOCKS: [&str; 10] = [
    "body",
    "body:json",
    "body:text",
    "body:xml",
    "body:graphql",
    "body:graphql:vars",
    "body:sparql",
    "docs",
    "tests",
    "assert",
];

/// Parse one `.bru` file as a request or an environment.
pub fn parse_single(text: &str, file_name: Option<&str>) -> FerroResult<ImportPlan> {
    let document = BruDocument::parse(text)?;
    let stem = file_name.map(file_stem);

    if find_method_block(&document).is_some() {
        let name = request_name(&document, stem);
        let mut plan = ImportPlan::new(ImportFormat::Bruno, name.clone());
        let context = CollectionContext::default();
        let request = build_request(&document, &context, &name, &mut plan.warnings);
        plan.requests.push(PlannedRequest {
            folder: String::new(),
            name,
            request,
        });
        return Ok(plan);
    }

    if document.has_block("vars") || document.has_block("vars:secret") {
        let draft =
            environment_draft(&document, stem.unwrap_or("Environment"), "").ok_or_else(|| {
                FerroError::new(
                    ErrorCode::Parse,
                    "The .bru file does not contain any environment values",
                )
            })?;
        let mut plan = ImportPlan::new(ImportFormat::Bruno, draft.name.clone());
        if draft.extends.is_some() {
            plan.warnings.push(ImportWarning::new(
                draft.name.clone(),
                "Environment inheritance is only resolved when importing the whole collection",
            ));
        }
        plan.environments.push(PlannedEnvironment {
            name: draft.name,
            values: draft.values,
            secrets: draft.secrets,
        });
        return Ok(plan);
    }

    Err(FerroError::new(
        ErrorCode::Parse,
        "The .bru file is not a Bruno request or environment",
    ))
}

/// Parse a Bruno collection folder, including environments and inherited auth.
pub fn parse_collection_dir(path: &Path) -> FerroResult<ImportPlan> {
    let metadata = fs::metadata(path).map_err(|error| {
        io_error(
            "Failed to inspect the Bruno collection",
            path.to_string_lossy(),
            &error,
        )
    })?;
    if !metadata.is_dir() {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "Choose a Bruno collection folder",
        ));
    }

    let mut walker = Walker {
        plan: ImportPlan::new(ImportFormat::Bruno, "Bruno collection".to_owned()),
        names: NameRegistry::default(),
        folders: HashSet::new(),
        ignored: HashSet::new(),
        bytes_read: 0,
        entries_visited: 0,
        saw_bru: false,
    };
    walker.load_metadata(path)?;
    walker.visit_root(path)?;
    if !walker.saw_bru {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "Choose a Bruno collection folder that contains .bru files",
        ));
    }
    Ok(walker.plan)
}

#[derive(Debug, Default)]
struct BruDocument {
    blocks: Vec<(String, BruBlock)>,
    scalars: Vec<(String, String)>,
}

#[derive(Debug)]
enum BruBlock {
    Entries(Vec<BruEntry>),
    Raw(String),
    List(Vec<String>),
}

#[derive(Debug, Clone)]
struct BruEntry {
    key: String,
    value: String,
    disabled: bool,
}

impl BruDocument {
    fn parse(text: &str) -> FerroResult<Self> {
        let normalized = text
            .trim_start_matches('\u{feff}')
            .replace("\r\n", "\n")
            .replace('\r', "\n");
        let lines: Vec<&str> = normalized.split('\n').collect();
        let mut document = Self::default();
        let mut index = 0;
        while index < lines.len() {
            let line = lines[index];
            if line.trim().is_empty() || line.starts_with(' ') || line.starts_with('\t') {
                index += 1;
                continue;
            }
            let Some((name, close)) = block_header(line) else {
                if !line.starts_with('#')
                    && !line.starts_with('@')
                    && let Some((key, value)) = split_entry(line)
                {
                    document.scalars.push((key, value));
                }
                index += 1;
                continue;
            };

            let mut end = index + 1;
            let mut closing = None;
            while end < lines.len() {
                let closing_line = lines[end].trim_end();
                let is_closing = match close {
                    '}' => closing_line == "}",
                    _ => closing_line == "]",
                };
                if is_closing {
                    closing = Some(end);
                    break;
                }
                end += 1;
            }
            let Some(end) = closing else {
                return Err(FerroError::new(
                    ErrorCode::Parse,
                    format!("The .bru {name} block is not closed"),
                ));
            };

            let content = &lines[index + 1..end];
            let block = if close == ']' {
                BruBlock::List(parse_list_entries(content))
            } else if is_raw_block(name) {
                BruBlock::Raw(dedent(content))
            } else {
                let entries = parse_entries(content);
                if name == "vars:secret" && entries.is_empty() {
                    BruBlock::List(parse_list_entries(content))
                } else {
                    BruBlock::Entries(entries)
                }
            };
            document.blocks.push((name.to_owned(), block));
            index = end + 1;
        }
        Ok(document)
    }

    fn block(&self, name: &str) -> Option<&BruBlock> {
        self.blocks
            .iter()
            .rev()
            .find(|(block_name, _)| block_name == name)
            .map(|(_, block)| block)
    }

    fn has_block(&self, name: &str) -> bool {
        self.block(name).is_some()
    }

    fn entries(&self, name: &str) -> &[BruEntry] {
        match self.block(name) {
            Some(BruBlock::Entries(entries)) => entries,
            _ => &[],
        }
    }

    fn raw(&self, name: &str) -> Option<&str> {
        match self.block(name) {
            Some(BruBlock::Raw(text)) => Some(text),
            _ => None,
        }
    }

    fn list(&self, name: &str) -> &[String] {
        match self.block(name) {
            Some(BruBlock::List(entries)) => entries,
            _ => &[],
        }
    }

    fn scalar(&self, name: &str) -> Option<&str> {
        self.scalars
            .iter()
            .rev()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
}

fn block_header(line: &str) -> Option<(&str, char)> {
    let line = line.trim_end();
    let (name, close) = if let Some(name) = line.strip_suffix(" {") {
        (name, '}')
    } else {
        (line.strip_suffix(" [")?, ']')
    };
    let name = name.trim();
    if name.is_empty()
        || !name.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, ':' | '-' | '_' | '.')
        })
    {
        return None;
    }
    Some((name, close))
}

fn is_raw_block(name: &str) -> bool {
    RAW_BLOCKS.contains(&name) || name.starts_with("script:")
}

fn parse_list_entries(lines: &[&str]) -> Vec<String> {
    let mut entries = Vec::new();
    for line in lines {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        for part in line.split(',') {
            let part = part
                .trim()
                .trim_matches(|character| matches!(character, '"' | '\'' | '{' | '}'))
                .trim();
            if !part.is_empty() {
                entries.push(part.to_owned());
            }
        }
    }
    entries
}

fn parse_entries(lines: &[&str]) -> Vec<BruEntry> {
    let mut entries = Vec::new();
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index].trim();
        if line.is_empty() || line.starts_with('#') {
            index += 1;
            continue;
        }
        if line.starts_with('@') {
            index += 1;
            if line.matches("'''").count() % 2 == 1 {
                while index < lines.len() {
                    let closed = lines[index].contains("'''");
                    index += 1;
                    if closed {
                        break;
                    }
                }
            }
            continue;
        }
        let disabled = line.starts_with('~');
        let content = if disabled {
            line[1..].trim_start()
        } else {
            line
        };
        if let Some((key, value)) = split_entry(content)
            && !key.trim().is_empty()
        {
            entries.push(BruEntry {
                key,
                value,
                disabled,
            });
        }
        index += 1;
    }
    entries
}

/// Split `key: value`, honoring a double-quoted key with escapes.
fn split_entry(line: &str) -> Option<(String, String)> {
    if let Some(rest) = line.strip_prefix('"') {
        let mut key = String::new();
        let mut characters = rest.char_indices();
        while let Some((index, character)) = characters.next() {
            match character {
                '\\' => {
                    if let Some((_, escaped)) = characters.next() {
                        key.push(escaped);
                    }
                }
                '"' => {
                    let after = &rest[index + character.len_utf8()..];
                    let value = after.trim_start().strip_prefix(':')?.trim().to_owned();
                    return Some((key, value));
                }
                other => key.push(other),
            }
        }
        return None;
    }
    let (key, value) = line.split_once(':')?;
    let key = key.trim();
    if key.is_empty() {
        return None;
    }
    Some((key.to_owned(), value.trim().to_owned()))
}

fn dedent(lines: &[&str]) -> String {
    let Some(start) = lines.iter().position(|line| !line.trim().is_empty()) else {
        return String::new();
    };
    let end = lines
        .iter()
        .rposition(|line| !line.trim().is_empty())
        .map_or(start, |index| index + 1);
    let content = &lines[start..end];
    let indent = content
        .iter()
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            line.chars()
                .take_while(|character| character.is_whitespace())
                .count()
        })
        .min()
        .unwrap_or(0);
    content
        .iter()
        .map(|line| {
            if line.trim().is_empty() {
                String::new()
            } else {
                strip_indent(line, indent).to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn strip_indent(line: &str, indent: usize) -> &str {
    let mut remaining = indent;
    for (index, character) in line.char_indices() {
        if remaining == 0 {
            return &line[index..];
        }
        if character.is_whitespace() {
            remaining -= 1;
        } else {
            return &line[index..];
        }
    }
    ""
}

fn find_method_block(document: &BruDocument) -> Option<&'static str> {
    METHOD_BLOCKS
        .iter()
        .copied()
        .find(|name| document.has_block(name))
}

fn method_for_block(name: &str) -> HttpMethod {
    match name {
        "post" => HttpMethod::Post,
        "put" => HttpMethod::Put,
        "patch" => HttpMethod::Patch,
        "delete" => HttpMethod::Delete,
        "head" => HttpMethod::Head,
        "options" => HttpMethod::Options,
        _ => HttpMethod::Get,
    }
}

fn meta_type(document: &BruDocument) -> Option<String> {
    document
        .entries("meta")
        .iter()
        .find(|entry| entry.key == "type")
        .map(|entry| entry.value.trim().to_ascii_lowercase())
}

fn request_name(document: &BruDocument, file_stem: Option<&str>) -> String {
    let raw = document
        .entries("meta")
        .iter()
        .find(|entry| entry.key == "name")
        .map(|entry| entry.value.trim())
        .filter(|name| !name.is_empty())
        .or(file_stem)
        .unwrap_or("Request");
    clean_display_name(raw, "Request")
}

fn build_request(
    document: &BruDocument,
    context: &CollectionContext,
    path: &str,
    warnings: &mut Vec<ImportWarning>,
) -> RequestFile {
    let method_block = find_method_block(document);
    let method = match method_block {
        Some(name) if name == "trace" || name == "connect" => {
            warnings.push(ImportWarning::new(
                path,
                format!(
                    "The {} method is not supported; the request was imported as GET",
                    name.to_ascii_uppercase()
                ),
            ));
            HttpMethod::Get
        }
        Some(name) => method_for_block(name),
        None if meta_type(document).as_deref() == Some("graphql")
            && document.has_block("body:graphql") =>
        {
            HttpMethod::Post
        }
        None => HttpMethod::Get,
    };
    let (url, params) = request_url(document, method_block.unwrap_or("get"));
    let headers = merge_headers(&context.headers, header_entries(document));
    let auth = resolve_auth(document, method_block, &context.auth);
    if let Some(message) = auth.warning {
        warnings.push(ImportWarning::new(path, message));
    }
    let body = request_body(document, path, warnings);
    let description = document
        .raw("docs")
        .map(str::trim)
        .filter(|description| !description.is_empty())
        .map(str::to_owned);

    RequestFile {
        version: 1,
        transport: RequestTransport::Http,
        method,
        url,
        params,
        headers,
        auth: auth.config,
        body,
        settings: RequestSettings::default(),
        description,
        extra: serde_json::Map::new(),
    }
}

fn request_url(document: &BruDocument, method_block: &str) -> (String, Vec<KeyValuePair>) {
    let mut url = document
        .entries(method_block)
        .iter()
        .find(|entry| entry.key == "url")
        .map(|entry| entry.value.clone())
        .unwrap_or_default();
    let mut params = Vec::new();
    for entry in document.entries("params:query") {
        if entry.key.trim().is_empty() {
            continue;
        }
        params.push(KeyValuePair {
            key: entry.key.clone(),
            value: entry.value.clone(),
            enabled: !entry.disabled,
        });
    }
    if let Some((base, query)) = url.split_once('?') {
        let base = base.to_owned();
        let query = query.to_owned();
        if params.is_empty() {
            params = parse_query(&query);
        }
        url = base;
    }
    let url = apply_path_params(&url, document.entries("params:path"));
    (url, params)
}

fn parse_query(query: &str) -> Vec<KeyValuePair> {
    query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            KeyValuePair {
                key: key.to_owned(),
                value: value.to_owned(),
                enabled: true,
            }
        })
        .collect()
}

fn apply_path_params(url: &str, entries: &[BruEntry]) -> String {
    let enabled: Vec<&BruEntry> = entries.iter().filter(|entry| !entry.disabled).collect();
    url.split('/')
        .map(|segment| {
            let name = if let Some(name) = segment.strip_prefix(':') {
                if name.is_empty() {
                    return segment.to_owned();
                }
                name
            } else if segment.starts_with('{') && segment.ends_with('}') && segment.len() > 2 {
                &segment[1..segment.len() - 1]
            } else {
                return segment.to_owned();
            };
            match enabled
                .iter()
                .find(|entry| entry.key == name && !entry.value.is_empty())
            {
                Some(entry) => entry.value.clone(),
                None => format!("{{{{{}}}}}", template_name(name)),
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn header_entries(document: &BruDocument) -> Vec<KeyValuePair> {
    document
        .entries("headers")
        .iter()
        .filter(|entry| {
            !entry.key.trim().is_empty()
                && !entry.key.eq_ignore_ascii_case("host")
                && !entry.key.eq_ignore_ascii_case("content-length")
                && !entry.key.eq_ignore_ascii_case("content-type")
        })
        .map(|entry| KeyValuePair {
            key: entry.key.clone(),
            value: entry.value.clone(),
            enabled: !entry.disabled,
        })
        .collect()
}

/// Merge headers so inherited entries keep their position and request values win.
fn merge_headers(inherited: &[KeyValuePair], overrides: Vec<KeyValuePair>) -> Vec<KeyValuePair> {
    let mut merged = inherited.to_vec();
    for header in overrides {
        match merged
            .iter_mut()
            .find(|existing| existing.key.eq_ignore_ascii_case(&header.key))
        {
            Some(existing) => *existing = header,
            None => merged.push(header),
        }
    }
    merged
}

#[derive(Clone, Default)]
struct CollectionContext {
    headers: Vec<KeyValuePair>,
    auth: AuthConfig,
}

fn context_from_document(
    document: &BruDocument,
    parent: &CollectionContext,
    path: &str,
    warnings: &mut Vec<ImportWarning>,
) -> CollectionContext {
    let auth = resolve_auth(document, None, &parent.auth);
    if let Some(message) = auth.warning {
        warnings.push(ImportWarning::new(path, message));
    }
    CollectionContext {
        headers: merge_headers(&parent.headers, header_entries(document)),
        auth: auth.config,
    }
}

struct AuthResolution {
    config: AuthConfig,
    warning: Option<String>,
}

fn resolve_auth(
    document: &BruDocument,
    method_block: Option<&str>,
    inherited: &AuthConfig,
) -> AuthResolution {
    let mode = auth_mode(document, method_block);
    let resolved = |config: AuthConfig| AuthResolution {
        config,
        warning: None,
    };
    match mode.as_deref() {
        None | Some("inherit") => resolved(inherited.clone()),
        Some("none") => resolved(AuthConfig::None),
        Some("bearer") => resolved(AuthConfig::Bearer {
            token: auth_field(document, "bearer", "token"),
        }),
        Some("basic") => resolved(AuthConfig::Basic {
            username: auth_field(document, "basic", "username"),
            password: auth_field(document, "basic", "password"),
        }),
        Some("apikey") => {
            let placement = auth_field(document, "apikey", "placement");
            let placement = if placement.is_empty() {
                auth_field(document, "apikey", "in")
            } else {
                placement
            };
            let location = if matches!(
                placement.trim().to_ascii_lowercase().as_str(),
                "query" | "queryparams"
            ) {
                ApiKeyLocation::Query
            } else {
                ApiKeyLocation::Header
            };
            resolved(AuthConfig::ApiKey {
                key: auth_field(document, "apikey", "key"),
                value: auth_field(document, "apikey", "value"),
                location,
            })
        }
        Some(other) => AuthResolution {
            config: AuthConfig::None,
            warning: Some(format!("Unsupported Bruno auth type: {other}")),
        },
    }
}

fn auth_mode(document: &BruDocument, method_block: Option<&str>) -> Option<String> {
    if let Some(block) = method_block
        && let Some(entry) = document
            .entries(block)
            .iter()
            .find(|entry| entry.key.eq_ignore_ascii_case("auth"))
        && !entry.value.trim().is_empty()
    {
        return Some(entry.value.trim().to_ascii_lowercase());
    }
    if let Some(entry) = document.entries("auth").iter().find(|entry| {
        entry.key.eq_ignore_ascii_case("mode") || entry.key.eq_ignore_ascii_case("type")
    }) && !entry.value.trim().is_empty()
    {
        return Some(entry.value.trim().to_ascii_lowercase());
    }
    document.blocks.iter().rev().find_map(|(name, _)| {
        name.strip_prefix("auth:")
            .filter(|mode| !mode.is_empty())
            .map(str::to_ascii_lowercase)
    })
}

fn auth_field(document: &BruDocument, mode: &str, key: &str) -> String {
    let block = format!("auth:{mode}");
    if let Some(entry) = document
        .entries(&block)
        .iter()
        .find(|entry| entry.key.eq_ignore_ascii_case(key))
    {
        return entry.value.clone();
    }
    document
        .entries("auth")
        .iter()
        .find(|entry| entry.key.eq_ignore_ascii_case(key))
        .map(|entry| entry.value.clone())
        .unwrap_or_default()
}

fn request_body(
    document: &BruDocument,
    path: &str,
    warnings: &mut Vec<ImportWarning>,
) -> RequestBody {
    if let Some(raw) = document.raw("body:json").or_else(|| document.raw("body")) {
        return if raw.is_empty() {
            RequestBody::None
        } else {
            RequestBody::Json {
                raw: raw.to_owned(),
            }
        };
    }
    if let Some(raw) = document.raw("body:text") {
        return if raw.is_empty() {
            RequestBody::None
        } else {
            RequestBody::Text {
                raw: raw.to_owned(),
            }
        };
    }
    if let Some(raw) = document.raw("body:xml") {
        return if raw.is_empty() {
            RequestBody::None
        } else {
            RequestBody::Xml {
                raw: raw.to_owned(),
            }
        };
    }
    if let Some(query) = document.raw("body:graphql") {
        let variables = document.raw("body:graphql:vars").unwrap_or_default();
        return if query.is_empty() && variables.is_empty() {
            RequestBody::None
        } else {
            RequestBody::Graphql {
                query: query.to_owned(),
                variables: variables.to_owned(),
                operation_name: String::new(),
            }
        };
    }
    if document.has_block("body:form-urlencoded") {
        let fields = form_fields(document.entries("body:form-urlencoded"));
        return if fields.is_empty() {
            RequestBody::None
        } else {
            RequestBody::FormUrlEncoded { fields }
        };
    }
    if document.has_block("body:multipart-form") {
        let fields = multipart_fields(document.entries("body:multipart-form"), path, warnings);
        return if fields.is_empty() {
            RequestBody::None
        } else {
            RequestBody::Multipart { fields }
        };
    }
    if let Some(raw) = document.raw("body:sparql") {
        return if raw.is_empty() {
            RequestBody::None
        } else {
            RequestBody::Text {
                raw: raw.to_owned(),
            }
        };
    }
    if document.has_block("body:file") {
        warnings.push(ImportWarning::new(
            path,
            "A binary file body was skipped because its path is relative to the Bruno collection",
        ));
    }
    RequestBody::None
}

fn form_fields(entries: &[BruEntry]) -> Vec<KeyValuePair> {
    entries
        .iter()
        .filter(|entry| !entry.key.trim().is_empty())
        .map(|entry| KeyValuePair {
            key: entry.key.clone(),
            value: entry.value.clone(),
            enabled: !entry.disabled,
        })
        .collect()
}

fn multipart_fields(
    entries: &[BruEntry],
    path: &str,
    warnings: &mut Vec<ImportWarning>,
) -> Vec<MultipartField> {
    let mut fields = Vec::new();
    for entry in entries {
        if entry.key.trim().is_empty() {
            continue;
        }
        if let Some(file_path) = file_part_path(&entry.value) {
            warnings.push(ImportWarning::new(
                path,
                "A file part was imported without a workspace file. Attach it before sending.",
            ));
            fields.push(MultipartField {
                key: entry.key.clone(),
                value: String::new(),
                enabled: false,
                kind: MultipartFieldKind::File,
                file_path: safe_relative_file(file_path),
            });
            continue;
        }
        fields.push(MultipartField {
            key: entry.key.clone(),
            value: entry.value.clone(),
            enabled: !entry.disabled,
            kind: MultipartFieldKind::Text,
            file_path: None,
        });
    }
    fields
}

/// Extract the path from `@file(path)` and ignore a trailing `@contentType(...)`.
fn file_part_path(value: &str) -> Option<&str> {
    let rest = value.trim().strip_prefix("@file(")?;
    let end = rest.find(')')?;
    Some(rest[..end].trim())
}

struct EnvironmentDraft {
    name: String,
    path: String,
    values: Vec<EnvironmentValue>,
    secrets: Vec<EnvironmentValue>,
    extends: Option<String>,
}

fn environment_draft(
    document: &BruDocument,
    file_stem: &str,
    path: &str,
) -> Option<EnvironmentDraft> {
    let mut values = Vec::new();
    let mut seen = HashSet::new();
    for entry in document.entries("vars") {
        let key = entry.key.trim();
        if key.is_empty() || !seen.insert(key.to_owned()) {
            continue;
        }
        values.push(EnvironmentValue {
            key: key.to_owned(),
            value: entry.value.clone(),
            enabled: !entry.disabled,
        });
    }

    let mut secrets = Vec::new();
    let mut seen = HashSet::new();
    for key in document.list("vars:secret") {
        push_secret(&mut secrets, &mut seen, key);
    }
    for entry in document.entries("vars:secret") {
        push_secret(&mut secrets, &mut seen, &entry.key);
    }

    if values.is_empty() && secrets.is_empty() {
        return None;
    }
    Some(EnvironmentDraft {
        name: clean_display_name(file_stem, "Environment"),
        path: path.to_owned(),
        values,
        secrets,
        extends: document
            .scalar("extends")
            .map(str::trim)
            .map(|value| value.trim_matches('"'))
            .filter(|value| !value.is_empty())
            .map(str::to_owned),
    })
}

fn push_secret(secrets: &mut Vec<EnvironmentValue>, seen: &mut HashSet<String>, key: &str) {
    let key = key.trim();
    if !key.is_empty() && seen.insert(key.to_owned()) {
        secrets.push(EnvironmentValue {
            key: key.to_owned(),
            value: String::new(),
            enabled: true,
        });
    }
}

fn resolve_environments(drafts: Vec<EnvironmentDraft>, plan: &mut ImportPlan) {
    let by_name: HashMap<String, usize> = drafts
        .iter()
        .enumerate()
        .map(|(index, draft)| (draft.name.to_lowercase(), index))
        .collect();
    for index in 0..drafts.len() {
        let mut chain = Vec::new();
        let mut visited = HashSet::new();
        let mut current = index;
        loop {
            if !visited.insert(current) {
                plan.warnings.push(ImportWarning::new(
                    drafts[current].path.clone(),
                    "Environment inheritance contains a cycle; the extends link was ignored",
                ));
                break;
            }
            chain.push(current);
            let Some(parent_name) = drafts[current].extends.as_deref() else {
                break;
            };
            match by_name.get(&parent_name.to_lowercase()) {
                Some(&parent) => current = parent,
                None => {
                    plan.warnings.push(ImportWarning::new(
                        drafts[current].path.clone(),
                        format!(
                            "The parent environment \"{parent_name}\" was not found; the extends link was ignored"
                        ),
                    ));
                    break;
                }
            }
        }

        let mut values = Vec::new();
        let mut secrets = Vec::new();
        for &draft_index in chain.iter().rev() {
            merge_values(&mut values, &drafts[draft_index].values);
            merge_values(&mut secrets, &drafts[draft_index].secrets);
        }
        plan.environments.push(PlannedEnvironment {
            name: drafts[index].name.clone(),
            values,
            secrets,
        });
    }
}

fn merge_values(target: &mut Vec<EnvironmentValue>, source: &[EnvironmentValue]) {
    for value in source {
        match target.iter_mut().find(|existing| existing.key == value.key) {
            Some(existing) => {
                existing.value = value.value.clone();
                existing.enabled = value.enabled;
            }
            None => target.push(value.clone()),
        }
    }
}

struct Walker {
    plan: ImportPlan,
    names: NameRegistry,
    folders: HashSet<String>,
    ignored: HashSet<String>,
    bytes_read: u64,
    entries_visited: usize,
    saw_bru: bool,
}

impl Walker {
    fn load_metadata(&mut self, root: &Path) -> FerroResult<()> {
        let directory_name = root
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        let mut source_name = clean_display_name(directory_name, "Bruno collection");
        if let Some(text) = self.read_text(&root.join("bruno.json"), "bruno.json")? {
            match serde_json::from_str::<Value>(&text) {
                Ok(Value::Object(object)) => {
                    if let Some(name) = object.get("name").and_then(Value::as_str) {
                        source_name = clean_display_name(name, "Bruno collection");
                    }
                    for name in object
                        .get("ignore")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                    {
                        self.ignored.insert(name.to_owned());
                    }
                }
                Ok(_) => self.warn(
                    "bruno.json",
                    "The bruno.json file is not an object; defaults were used",
                ),
                Err(_) => self.warn(
                    "bruno.json",
                    "The bruno.json file is not valid JSON; defaults were used",
                ),
            }
        }
        self.plan.source_name = source_name;
        Ok(())
    }

    fn visit_root(&mut self, root: &Path) -> FerroResult<()> {
        let mut context = CollectionContext::default();
        if let Some(text) = self.read_text(&root.join("collection.bru"), "collection.bru")? {
            match BruDocument::parse(&text) {
                Ok(document) => {
                    context = context_from_document(
                        &document,
                        &context,
                        "collection.bru",
                        &mut self.plan.warnings,
                    );
                }
                Err(error) => self.warn("collection.bru", error.message),
            }
        }

        let environments = root.join("environments");
        if is_symlink(&environments) {
            // Never follow linked folders.
        } else if environments.is_dir() {
            self.read_environments(&environments)?;
        }

        for entry in self.entries(root, "")? {
            let name = entry_name(&entry);
            if name == "environments" || self.is_skipped(&name) {
                continue;
            }
            let file_type = entry.file_type().map_err(|error| {
                io_error("Failed to inspect the Bruno collection", &name, &error)
            })?;
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                self.visit_folder(&entry.path(), "", 1, &context, &name)?;
            } else if file_type.is_file() && is_bru_file(&name) && !is_metadata(&name) {
                self.visit_request(&entry.path(), "", &context, &name)?;
            }
        }
        Ok(())
    }

    fn visit_folder(
        &mut self,
        dir: &Path,
        parent: &str,
        depth: usize,
        parent_context: &CollectionContext,
        relative: &str,
    ) -> FerroResult<()> {
        if depth > MAX_DEPTH {
            self.warn(relative, "Folders deeper than 32 levels were skipped");
            return Ok(());
        }
        let directory_name = dir
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("Folder");
        let mut display_name = clean_display_name(directory_name, "Folder");
        let mut context = parent_context.clone();
        let metadata_path = dir.join("folder.bru");
        let metadata_relative = format!("{relative}/folder.bru");
        if let Some(text) = self.read_text(&metadata_path, &metadata_relative)? {
            match BruDocument::parse(&text) {
                Ok(document) => {
                    if let Some(name) = document
                        .entries("meta")
                        .iter()
                        .find(|entry| entry.key == "name")
                        .map(|entry| entry.value.trim())
                        .filter(|name| !name.is_empty())
                    {
                        display_name = clean_display_name(name, "Folder");
                    }
                    context = context_from_document(
                        &document,
                        parent_context,
                        &metadata_relative,
                        &mut self.plan.warnings,
                    );
                }
                Err(error) => self.warn(&metadata_relative, error.message),
            }
        }

        let folder = join(parent, &display_name);
        if self.folders.insert(folder.clone()) {
            self.plan.folders.push(folder.clone());
        }

        for entry in self.entries(dir, relative)? {
            let name = entry_name(&entry);
            if self.is_skipped(&name) {
                continue;
            }
            let file_type = entry.file_type().map_err(|error| {
                io_error("Failed to inspect the Bruno collection", &name, &error)
            })?;
            if file_type.is_symlink() {
                continue;
            }
            let child_relative = format!("{relative}/{name}");
            if file_type.is_dir() {
                self.visit_folder(&entry.path(), &folder, depth + 1, &context, &child_relative)?;
            } else if file_type.is_file() && is_bru_file(&name) && !is_metadata(&name) {
                self.visit_request(&entry.path(), &folder, &context, &child_relative)?;
            }
        }
        Ok(())
    }

    fn visit_request(
        &mut self,
        path: &Path,
        folder: &str,
        context: &CollectionContext,
        relative: &str,
    ) -> FerroResult<()> {
        let Some(text) = self.read_text(path, relative)? else {
            return Ok(());
        };
        self.saw_bru = true;
        let document = match BruDocument::parse(&text) {
            Ok(document) => document,
            Err(error) => {
                self.warn(relative, error.message);
                return Ok(());
            }
        };
        if self.plan.requests.len() >= MAX_REQUESTS {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "This collection contains more than 2000 requests",
            ));
        }
        let file_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("Request");
        let name = request_name(&document, Some(file_stem(file_name)));
        let name = self.names.unique(folder, &name);
        let request_path = join(folder, &name);
        let request = build_request(&document, context, &request_path, &mut self.plan.warnings);
        self.plan.requests.push(PlannedRequest {
            folder: folder.to_owned(),
            name,
            request,
        });
        Ok(())
    }

    fn read_environments(&mut self, dir: &Path) -> FerroResult<()> {
        let mut drafts = Vec::new();
        for entry in self.entries(dir, "environments")? {
            let name = entry_name(&entry);
            if self.is_skipped(&name) || !is_bru_file(&name) {
                continue;
            }
            let file_type = entry.file_type().map_err(|error| {
                io_error("Failed to inspect the Bruno collection", &name, &error)
            })?;
            if !file_type.is_file() {
                continue;
            }
            let relative = format!("environments/{name}");
            let Some(text) = self.read_text(&entry.path(), &relative)? else {
                continue;
            };
            self.saw_bru = true;
            match BruDocument::parse(&text) {
                Ok(document) => {
                    if let Some(draft) = environment_draft(&document, file_stem(&name), &relative) {
                        drafts.push(draft);
                    }
                }
                Err(error) => self.warn(&relative, error.message),
            }
        }
        resolve_environments(drafts, &mut self.plan);
        Ok(())
    }

    fn read_text(&mut self, path: &Path, relative: &str) -> FerroResult<Option<String>> {
        let metadata = match fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(io_error(
                    "Failed to read the Bruno collection",
                    relative,
                    &error,
                ));
            }
        };
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Ok(None);
        }
        if self.bytes_read.saturating_add(metadata.len()) > MAX_IMPORT_BYTES {
            return Err(
                FerroError::new(ErrorCode::InvalidInput, "The import folder is too large")
                    .with_detail("Limit: 20 MiB"),
            );
        }
        let bytes = fs::read(path)
            .map_err(|error| io_error("Failed to read the Bruno collection", relative, &error))?;
        self.bytes_read = self.bytes_read.saturating_add(bytes.len() as u64);
        let text = String::from_utf8(bytes).map_err(|_| {
            FerroError::new(ErrorCode::Parse, "The .bru file is not valid UTF-8 text")
                .with_path(relative)
        })?;
        Ok(Some(text))
    }

    fn entries(&mut self, dir: &Path, relative: &str) -> FerroResult<Vec<fs::DirEntry>> {
        let read = fs::read_dir(dir)
            .map_err(|error| io_error("Failed to read the Bruno collection", relative, &error))?;
        let mut entries = Vec::new();
        for entry in read {
            entries.push(entry.map_err(|error| {
                io_error("Failed to read the Bruno collection", relative, &error)
            })?);
        }
        self.entries_visited = self.entries_visited.saturating_add(entries.len());
        if self.entries_visited > MAX_ENTRIES {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "The import folder contains too many files",
            ));
        }
        entries.sort_by_key(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (name.to_lowercase(), name)
        });
        Ok(entries)
    }

    fn is_skipped(&self, name: &str) -> bool {
        name.starts_with('.') || name == "node_modules" || self.ignored.contains(name)
    }

    fn warn(&mut self, path: &str, message: impl Into<String>) {
        self.plan.warnings.push(ImportWarning::new(path, message));
    }
}

fn entry_name(entry: &fs::DirEntry) -> String {
    entry.file_name().to_string_lossy().into_owned()
}

fn is_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_symlink())
        .unwrap_or(false)
}

fn is_bru_file(name: &str) -> bool {
    name.to_ascii_lowercase().ends_with(".bru")
}

fn is_metadata(name: &str) -> bool {
    name.eq_ignore_ascii_case("collection.bru") || name.eq_ignore_ascii_case("folder.bru")
}

fn file_stem(name: &str) -> &str {
    name.rsplit_once('.').map_or(name, |(stem, _)| stem)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::{parse_collection_dir, parse_single};
    use crate::models::import::ImportFormat;
    use crate::models::request::{AuthConfig, HttpMethod, MultipartFieldKind, RequestBody};

    fn write(path: &std::path::Path, text: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create directory");
        }
        fs::write(path, text).expect("write file");
    }

    #[test]
    fn parses_a_single_request() {
        let text = r#"meta {
  name: Get Users
  type: http
  seq: 1
}

get {
  url: https://api.example.test/users/:id?active=true
  auth: bearer
}

params:query {
  page: 1
}

params:path {
  id: {{userId}}
}

headers {
  Accept: application/json
  ~X-Debug: 1
}

auth:bearer {
  token: {{token}}
}

body:json {
  {
    "name": "Ada"
  }
}

docs {
  List users
}
"#;
        let plan = parse_single(text, Some("get-users.bru")).expect("parse");
        assert_eq!(plan.format, ImportFormat::Bruno);
        assert_eq!(plan.source_name, "Get Users");
        assert_eq!(plan.requests.len(), 1);
        let request = &plan.requests[0].request;
        assert_eq!(request.method, HttpMethod::Get);
        assert_eq!(request.url, "https://api.example.test/users/{{userId}}");
        assert_eq!(request.params.len(), 1);
        assert_eq!(request.params[0].key, "page");
        assert_eq!(request.headers.len(), 2);
        assert!(!request.headers[1].enabled);
        assert_eq!(
            request.auth,
            AuthConfig::Bearer {
                token: "{{token}}".to_owned()
            }
        );
        let RequestBody::Json { raw } = &request.body else {
            panic!("expected json body");
        };
        assert_eq!(raw, "{\n  \"name\": \"Ada\"\n}");
        assert_eq!(request.description.as_deref(), Some("List users"));
    }

    #[test]
    fn parses_a_single_environment() {
        let text = r#"vars {
  baseUrl: https://api.example.test
  token: abc
}

vars:secret [
  apiKey,
  other
]
"#;
        let plan = parse_single(text, Some("staging.bru")).expect("parse");
        assert_eq!(plan.format, ImportFormat::Bruno);
        assert_eq!(plan.source_name, "staging");
        assert_eq!(plan.environments.len(), 1);
        let environment = &plan.environments[0];
        assert_eq!(environment.name, "staging");
        assert_eq!(environment.values.len(), 2);
        assert_eq!(environment.secrets.len(), 2);
        assert_eq!(environment.secrets[0].value, "");
        assert!(environment.secrets[0].enabled);
    }

    #[test]
    fn parses_brace_style_secret_vars() {
        let text =
            "vars {\n  baseUrl: https://example.test\n}\n\nvars:secret {\n  apiKey, other\n}\n";
        let plan = parse_single(text, Some("staging.bru")).expect("parse");
        assert_eq!(plan.environments[0].secrets.len(), 2);
        assert_eq!(plan.environments[0].secrets[0].key, "apiKey");
    }

    #[test]
    fn parses_graphql_and_multipart_bodies() {
        let graphql = r#"meta {
  name: Graph
  type: graphql
}

post {
  url: https://api.example.test/graphql
}

body:graphql {
  query {
    ping
  }
}

body:graphql:vars {
  {"id": 1}
}
"#;
        let plan = parse_single(graphql, None).expect("parse");
        let RequestBody::Graphql {
            query, variables, ..
        } = &plan.requests[0].request.body
        else {
            panic!("expected graphql body");
        };
        assert!(query.contains("ping"));
        assert_eq!(variables, "{\"id\": 1}");

        let multipart = r#"meta {
  name: Upload
}

post {
  url: https://api.example.test/upload
}

body:multipart-form {
  file: @file(data/logo.png) @contentType(image/png)
  note: hello
}
"#;
        let plan = parse_single(multipart, None).expect("parse");
        let RequestBody::Multipart { fields } = &plan.requests[0].request.body else {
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
        assert!(
            plan.warnings
                .iter()
                .any(|warning| warning.message.contains("file part"))
        );
    }

    #[test]
    fn maps_trace_to_get_with_a_warning() {
        let text = "trace {\n  url: https://example.test\n}\n";
        let plan = parse_single(text, None).expect("parse");
        assert_eq!(plan.requests[0].request.method, HttpMethod::Get);
        assert!(
            plan.warnings
                .iter()
                .any(|warning| warning.message.contains("TRACE"))
        );
    }

    #[test]
    fn reports_unclosed_blocks_without_contents() {
        let error = parse_single("get {\n  url: https://secret.example.test\n", None)
            .expect_err("rejected");
        assert_eq!(error.code, crate::error::ErrorCode::Parse);
        assert!(error.message.contains("get"));
        assert!(!error.message.contains("secret.example.test"));
    }

    #[test]
    fn imports_a_collection_with_inheritance() {
        let directory = tempfile::tempdir().expect("temp dir");
        let root = directory.path();
        write(
            &root.join("bruno.json"),
            "{\"name\":\"Demo API\",\"ignore\":[\"ignored.bru\"]}",
        );
        write(
            &root.join("collection.bru"),
            "headers {\n  X-Collection: yes\n}\n\nauth {\n  mode: bearer\n}\n\nauth:bearer {\n  token: {{token}}\n}\n",
        );
        write(
            &root.join("users").join("folder.bru"),
            "meta {\n  name: Users\n}\n\nheaders {\n  X-Folder: yes\n  Accept: text/plain\n}\n",
        );
        write(
            &root.join("users").join("list.bru"),
            "meta {\n  name: List\n}\n\nget {\n  url: https://api.example.test/users\n  auth: inherit\n}\n\nheaders {\n  Accept: application/json\n}\n",
        );
        write(
            &root.join("ignored.bru"),
            "get {\n  url: https://example.test\n}\n",
        );
        write(
            &root.join("environments").join("base.bru"),
            "vars {\n  baseUrl: https://base.test\n  region: eu\n}\n",
        );
        write(
            &root.join("environments").join("child.bru"),
            "extends: base\n\nvars {\n  baseUrl: https://child.test\n}\n",
        );

        let plan = parse_collection_dir(root).expect("parse");
        assert_eq!(plan.format, ImportFormat::Bruno);
        assert_eq!(plan.source_name, "Demo API");
        assert_eq!(plan.folders, vec!["Users".to_owned()]);
        assert_eq!(plan.requests.len(), 1);
        let request = &plan.requests[0];
        assert_eq!(request.folder, "Users");
        assert_eq!(request.name, "List");
        assert_eq!(request.request.url, "https://api.example.test/users");
        let headers: Vec<(&str, &str)> = request
            .request
            .headers
            .iter()
            .map(|header| (header.key.as_str(), header.value.as_str()))
            .collect();
        assert_eq!(
            headers,
            vec![
                ("X-Collection", "yes"),
                ("X-Folder", "yes"),
                ("Accept", "application/json"),
            ]
        );
        assert_eq!(
            request.request.auth,
            AuthConfig::Bearer {
                token: "{{token}}".to_owned()
            }
        );
        let child = plan
            .environments
            .iter()
            .find(|environment| environment.name == "child")
            .expect("child environment");
        assert_eq!(child.values.len(), 2);
        assert_eq!(child.values[0].key, "baseUrl");
        assert_eq!(child.values[0].value, "https://child.test");
        assert_eq!(child.values[1].key, "region");
        assert_eq!(child.values[1].value, "eu");
    }

    #[test]
    fn skips_malformed_requests_in_a_collection() {
        let directory = tempfile::tempdir().expect("temp dir");
        let root = directory.path();
        write(
            &root.join("bad.bru"),
            "get {\n  url: https://example.test/broken\n",
        );
        write(
            &root.join("good.bru"),
            "meta {\n  name: Good\n}\n\nget {\n  url: https://example.test/good\n}\n",
        );
        let plan = parse_collection_dir(root).expect("parse");
        assert_eq!(plan.requests.len(), 1);
        assert_eq!(plan.requests[0].name, "Good");
        assert!(
            plan.warnings
                .iter()
                .any(|warning| warning.path == "bad.bru")
        );
    }

    #[test]
    fn rejects_folders_without_bru_files() {
        let directory = tempfile::tempdir().expect("temp dir");
        fs::write(directory.path().join("readme.md"), "hello").expect("write file");
        let error = parse_collection_dir(directory.path()).expect_err("rejected");
        assert_eq!(error.code, crate::error::ErrorCode::InvalidInput);
        assert!(error.message.contains(".bru"));
    }
}
