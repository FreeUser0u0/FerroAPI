//! Guarded single-request execution for the MCP `request_run` tool.

use std::time::Duration;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::headless::{
    HeadlessConfig, RunOptions, RunReport, SetupError, VariableOverride, WorkspaceContext,
    run_target,
};
use crate::template::is_valid_variable_name;

use super::inspect::validate_request_path;
use super::tools::RunArguments;

/// Maximum variable overrides accepted by `request_run`.
pub(crate) const MAX_VARIABLES: usize = 64;
/// Maximum size of one variable override value, in UTF-8 bytes.
pub(crate) const MAX_VARIABLE_VALUE_BYTES: usize = 64 * 1024;

pub(crate) const MCP_LIMITS: HeadlessConfig = HeadlessConfig {
    max_response_bytes: 5 * 1024 * 1024,
    preview_bytes: 32 * 1024,
    hard_duration: Some(Duration::from_secs(30)),
    max_attachment_bytes: Some(25 * 1024 * 1024),
};

/// Validate semantic limits and build the headless run options.
pub(crate) fn run_options(arguments: &RunArguments) -> FerroResult<RunOptions> {
    if arguments.variables.len() > MAX_VARIABLES {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            format!("At most {MAX_VARIABLES} variable overrides are allowed"),
        ));
    }
    let mut overrides = Vec::with_capacity(arguments.variables.len());
    for (key, value) in &arguments.variables {
        if !is_valid_variable_name(key) {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "Variable override names must match the template variable grammar",
            )
            .with_detail(key.clone()));
        }
        if value.len() > MAX_VARIABLE_VALUE_BYTES {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                format!(
                    "Variable override values must be {MAX_VARIABLE_VALUE_BYTES} bytes or smaller"
                ),
            )
            .with_detail(key.clone()));
        }
        overrides.push(VariableOverride {
            key: key.clone(),
            value: value.clone(),
        });
    }
    Ok(RunOptions {
        env: arguments.environment.clone(),
        overrides,
        fail_fast: false,
        limits: MCP_LIMITS,
    })
}

/// Validate the target and run exactly one workspace request.
pub(crate) async fn run_request(
    context: &WorkspaceContext,
    arguments: &RunArguments,
) -> Result<RunReport, FerroError> {
    let relative = validate_request_path(context, &arguments.path)?;
    let options = run_options(arguments)?;
    run_target(context, &relative, &options)
        .await
        .map_err(SetupError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_limits_match_the_tool_contract() {
        assert_eq!(MCP_LIMITS.max_response_bytes, 5 * 1024 * 1024);
        assert_eq!(MCP_LIMITS.preview_bytes, 32 * 1024);
        assert_eq!(MCP_LIMITS.hard_duration, Some(Duration::from_secs(30)));
        assert_eq!(MCP_LIMITS.max_attachment_bytes, Some(25 * 1024 * 1024));
    }

    #[test]
    fn options_disable_fail_fast_and_convert_variables() {
        let arguments = RunArguments {
            path: "req.ferro.json".to_owned(),
            environment: Some("dev".to_owned()),
            variables: vec![("token".to_owned(), "value".to_owned())],
        };
        let options = run_options(&arguments).expect("options");
        assert!(!options.fail_fast);
        assert_eq!(options.env.as_deref(), Some("dev"));
        assert_eq!(
            options.overrides,
            vec![VariableOverride {
                key: "token".to_owned(),
                value: "value".to_owned(),
            }]
        );
        assert_eq!(options.limits, MCP_LIMITS);
    }

    #[test]
    fn rejects_invalid_names_too_many_variables_and_oversized_values() {
        let base = RunArguments {
            path: "req.ferro.json".to_owned(),
            environment: None,
            variables: Vec::new(),
        };

        let mut bad_name = base.clone();
        bad_name.variables = vec![("1bad".to_owned(), "value".to_owned())];
        let error = run_options(&bad_name).expect_err("bad name");
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert_eq!(error.detail.as_deref(), Some("1bad"));

        let mut too_many = base.clone();
        too_many.variables = (0..=MAX_VARIABLES)
            .map(|index| (format!("v{index}"), "x".to_owned()))
            .collect();
        let error = run_options(&too_many).expect_err("too many");
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert!(error.message.contains("64"));

        let mut too_large = base;
        too_large.variables = vec![("token".to_owned(), "x".repeat(MAX_VARIABLE_VALUE_BYTES + 1))];
        let error = run_options(&too_large).expect_err("too large");
        assert_eq!(error.code, ErrorCode::InvalidInput);
        assert_eq!(error.detail.as_deref(), Some("token"));
        assert!(!error.message.contains("xxxx"));
    }
}
