use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::models::request::RequestFile;

fn default_version() -> u32 {
    1
}

fn default_true() -> bool {
    true
}

/// One environment variable. Public and secret files share this shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentValue {
    pub key: String,
    pub value: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

/// Contents of an environment file.
///
/// The file name is the display name; unknown fields are preserved so a newer
/// build can add settings without an older build destroying them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentFile {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub values: Vec<EnvironmentValue>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

impl Default for EnvironmentFile {
    fn default() -> Self {
        Self {
            version: 1,
            values: Vec::new(),
            extra: serde_json::Map::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentSummary {
    pub name: String,
    /// Every public value, including disabled ones.
    pub value_count: u32,
    /// Every secret value, including disabled ones.
    pub secret_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentList {
    /// Sorted case-insensitively by name.
    pub environments: Vec<EnvironmentSummary>,
    pub active: Option<String>,
    /// `defaultEnvironment` from `.ferroapi/workspace.json`, even when inactive.
    pub default: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedEnvironment {
    pub name: String,
    /// BLAKE3 hex digest of the public file bytes at load time.
    pub hash: String,
    /// `null` when no secrets file exists.
    pub secret_hash: Option<String>,
    /// Public file modification time, Unix epoch milliseconds.
    pub modified_at: u64,
    pub values: Vec<EnvironmentValue>,
    pub secrets: Vec<EnvironmentValue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateVariable {
    pub name: String,
    pub secret: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateResult {
    /// Resolved copy of the request. The caller's draft is never mutated.
    pub request: RequestFile,
    pub environment: Option<String>,
    /// Deduplicated, in first-appearance order.
    pub used: Vec<TemplateVariable>,
    /// Deduplicated, in first-appearance order.
    pub missing: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateResolveInput {
    pub request: RequestFile,
    #[serde(default)]
    pub environment: Option<String>,
}
