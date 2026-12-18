use serde::{Deserialize, Serialize};

use crate::models::environment::EnvironmentValue;
use crate::models::request::RequestFile;
use crate::models::workspace::TreeNode;

/// Source format detected while previewing an import.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImportFormat {
    Postman,
    PostmanEnvironment,
    OpenApi,
    Swagger,
    Curl,
    Insomnia,
    Bruno,
}

/// Non-fatal problem found while reading an import source.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportWarning {
    pub path: String,
    pub message: String,
}

impl ImportWarning {
    pub fn new(path: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            message: message.into(),
        }
    }
}

/// Display-only summary returned by the preview commands.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub import_id: String,
    pub format: ImportFormat,
    pub source_name: String,
    pub request_count: u32,
    pub folder_count: u32,
    pub environments: Vec<String>,
    pub warnings: Vec<ImportWarning>,
    pub nodes: Vec<TreeNode>,
}

/// How an apply run treats an existing target.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImportConflictPolicy {
    #[default]
    Skip,
    Overwrite,
    Rename,
}

/// Input for the apply command.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportApplyInput {
    pub import_id: String,
    /// Workspace-relative destination folder; empty is the workspace root.
    #[serde(default)]
    pub destination: String,
    #[serde(default)]
    pub policy: ImportConflictPolicy,
    #[serde(default)]
    pub include_environments: bool,
}

/// Outcome of one apply run.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub created: u32,
    pub overwritten: u32,
    pub skipped: u32,
    pub environments: Vec<String>,
    pub errors: Vec<ImportWarning>,
    pub first_request: Option<String>,
}

/// One request produced by a parser, before it is written to disk.
#[derive(Debug, Clone)]
pub struct PlannedRequest {
    /// Folder relative to the import destination; empty for the root.
    pub folder: String,
    pub name: String,
    pub request: RequestFile,
}

/// One environment produced by a parser.
#[derive(Debug, Clone)]
pub struct PlannedEnvironment {
    pub name: String,
    pub values: Vec<EnvironmentValue>,
    pub secrets: Vec<EnvironmentValue>,
}

/// Fully parsed import kept in the backend cache until apply or expiry.
#[derive(Debug, Clone)]
pub struct ImportPlan {
    pub format: ImportFormat,
    pub source_name: String,
    pub requests: Vec<PlannedRequest>,
    pub folders: Vec<String>,
    pub environments: Vec<PlannedEnvironment>,
    pub warnings: Vec<ImportWarning>,
}

impl ImportPlan {
    pub fn new(format: ImportFormat, source_name: String) -> Self {
        Self {
            format,
            source_name,
            requests: Vec::new(),
            folders: Vec::new(),
            environments: Vec::new(),
            warnings: Vec::new(),
        }
    }

    /// Build the display tree and counts for the preview command.
    pub fn preview(&self, import_id: String) -> ImportPreview {
        let mut children: std::collections::BTreeMap<String, Vec<TreeNode>> =
            std::collections::BTreeMap::new();
        children.insert(String::new(), Vec::new());
        for folder in &self.folders {
            let name = folder.rsplit('/').next().unwrap_or(folder);
            let parent = parent_of(folder);
            children
                .entry(folder.clone())
                .or_default()
                .push(TreeNode::folder(
                    folder.clone(),
                    name.to_owned(),
                    Vec::new(),
                ));
            children.entry(parent.to_owned()).or_default();
        }
        for request in &self.requests {
            let file_name = format!("{}.ferro.json", request.name);
            let path = join(&request.folder, &file_name);
            children
                .entry(request.folder.clone())
                .or_default()
                .push(TreeNode::request(path, request.name.clone()));
        }

        let mut paths: Vec<String> = children.keys().cloned().collect();
        paths.sort_by_key(|path| std::cmp::Reverse(path.matches('/').count()));
        for path in paths {
            if path.is_empty() {
                continue;
            }
            let Some(nodes) = children.remove(&path) else {
                continue;
            };
            let name = path.rsplit('/').next().unwrap_or(&path).to_owned();
            let parent = parent_of(&path).to_owned();
            children
                .entry(parent)
                .or_default()
                .push(TreeNode::folder(path, name, nodes));
        }
        if let Some(nodes) = children.get_mut("") {
            sort_tree(nodes);
        }

        ImportPreview {
            import_id,
            format: self.format,
            source_name: self.source_name.clone(),
            request_count: u32::try_from(self.requests.len()).unwrap_or(u32::MAX),
            folder_count: u32::try_from(self.folders.len()).unwrap_or(u32::MAX),
            environments: self
                .environments
                .iter()
                .map(|environment| environment.name.clone())
                .collect(),
            warnings: self.warnings.clone(),
            nodes: children.remove("").unwrap_or_default(),
        }
    }
}

fn parent_of(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(parent, _)| parent)
}

pub fn join(parent: &str, child: &str) -> String {
    if parent.is_empty() {
        child.to_owned()
    } else if child.is_empty() {
        parent.to_owned()
    } else {
        format!("{parent}/{child}")
    }
}

fn sort_tree(nodes: &mut [TreeNode]) {
    nodes.sort_by(|left, right| {
        let left_folder = left.kind == crate::models::workspace::NodeKind::Folder;
        let right_folder = right.kind == crate::models::workspace::NodeKind::Folder;
        right_folder
            .cmp(&left_folder)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
    for node in nodes {
        sort_tree(&mut node.children);
    }
}
