use serde::{Deserialize, Serialize};

use crate::models::environment::TemplateVariable;
use crate::models::request::RequestFile;

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SnippetLanguage {
    Curl,
    Python,
    Javascript,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetInput {
    pub request: RequestFile,
    pub language: SnippetLanguage,
    #[serde(default)]
    pub environment: Option<String>,
    #[serde(default = "default_true")]
    pub redact_secrets: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetResult {
    pub language: SnippetLanguage,
    pub code: String,
    pub environment: Option<String>,
    /// Deduplicated, in first-appearance order.
    pub used: Vec<TemplateVariable>,
    /// Deduplicated, in first-appearance order.
    pub missing: Vec<String>,
    pub redacted: bool,
}
