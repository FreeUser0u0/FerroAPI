use serde::{Deserialize, Serialize};

use crate::models::request::RequestFile;

fn default_version() -> u32 {
    1
}

/// Contents of `.ferroapi/workspace.json`.
///
/// The file is tracked in Git. Unknown fields are preserved so a newer build can
/// add settings without an older build destroying them on save.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFile {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_environment: Option<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

impl Default for WorkspaceFile {
    fn default() -> Self {
        Self {
            version: 1,
            name: None,
            default_environment: None,
            extra: serde_json::Map::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
    /// Absolute native path, for display only.
    pub root: String,
    pub name: String,
    /// True when `.ferroapi/` was created during this open call.
    pub initialized: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeKind {
    Folder,
    Request,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    /// Workspace-relative path with `/` separators.
    pub path: String,
    /// Display name; request files drop the `.ferro.json` suffix.
    pub name: String,
    pub kind: NodeKind,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<TreeNode>,
}

impl TreeNode {
    pub fn folder(path: String, name: String, children: Vec<TreeNode>) -> Self {
        Self {
            path,
            name,
            kind: NodeKind::Folder,
            children,
        }
    }

    pub fn request(path: String, name: String) -> Self {
        Self {
            path,
            name,
            kind: NodeKind::Request,
            children: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTree {
    pub root: String,
    pub name: String,
    pub nodes: Vec<TreeNode>,
    pub request_count: u32,
    /// Unix epoch milliseconds.
    pub scanned_at: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedRequest {
    pub path: String,
    pub name: String,
    /// BLAKE3 hex digest of the file bytes at load time.
    pub hash: String,
    /// Unix epoch milliseconds.
    pub modified_at: u64,
    pub request: RequestFile,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedRequest {
    pub path: String,
    pub name: String,
    pub hash: String,
    pub modified_at: u64,
    pub created: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedFolder {
    pub path: String,
    pub name: String,
}

/// Result of renaming, moving or duplicating a workspace entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryChange {
    pub from: String,
    pub to: String,
    pub name: String,
    pub kind: NodeKind,
    /// Files ignored while duplicating a folder.
    pub skipped_files: u32,
}

/// A file chosen inside the workspace for a request body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileRef {
    pub relative: String,
    pub name: String,
    pub size: u64,
    pub mime: String,
}

/// Payload of the `workspace:changed` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceChanged {
    /// Workspace-relative paths with `/` separators, de-duplicated.
    pub paths: Vec<String>,
}

/// A folder chosen as an import destination.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportDestination {
    pub path: String,
    pub name: String,
}
