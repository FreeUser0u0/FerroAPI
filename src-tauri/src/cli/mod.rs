//! Command-line interface for the `ferro` binary.

mod output;

use std::ffi::OsString;
use std::fs;
use std::io::{ErrorKind, IsTerminal, Write};
use std::path::{Path, PathBuf};

use clap::{Args, Parser, Subcommand, ValueEnum};
use serde::Serialize;

use crate::error::{ErrorCode, FerroError};
use crate::headless::{
    ErrorReport, HeadlessConfig, RunOptions, WorkspaceContext, parse_variable_overrides, run_target,
};
use crate::import::apply::apply_with_files;
use crate::import::ferro;
use crate::models::import::{
    ImportApplyInput, ImportConflictPolicy, ImportPlan, ImportResult, ImportWarning,
};
use crate::storage::{display_path, io_error};

#[derive(Debug, Parser)]
#[command(
    name = "ferro",
    version,
    about = "Run FerroAPI requests from the command line"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Run one request file or a folder of requests
    Run(RunArgs),
    /// Preview or apply an import from a file or folder
    Import(ImportArgs),
    /// Export the workspace as canonical plain-text files
    Export(ExportArgs),
    /// Print the CLI command and report schema document
    Schema(SchemaArgs),
    /// Serve the Model Context Protocol over stdio
    Mcp(McpArgs),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
enum ImportPolicy {
    Skip,
    Overwrite,
    Rename,
}

impl From<ImportPolicy> for ImportConflictPolicy {
    fn from(policy: ImportPolicy) -> Self {
        match policy {
            ImportPolicy::Skip => Self::Skip,
            ImportPolicy::Overwrite => Self::Overwrite,
            ImportPolicy::Rename => Self::Rename,
        }
    }
}

#[derive(Debug, Args)]
struct ImportArgs {
    /// Import source file or folder
    #[arg(value_name = "SOURCE")]
    source: PathBuf,
    /// Workspace folder (defaults to the nearest marker or current folder)
    #[arg(long, value_name = "DIR")]
    workspace: Option<PathBuf>,
    /// Workspace-relative destination folder (defaults to the workspace root)
    #[arg(long, value_name = "DIR")]
    destination: Option<String>,
    /// What to do when a request or environment already exists
    #[arg(long, value_name = "POLICY", value_enum, default_value_t = ImportPolicy::Skip)]
    policy: ImportPolicy,
    /// Write the import into the workspace (preview is the default)
    #[arg(long)]
    apply: bool,
    /// Also import environments from the source
    #[arg(long = "include-environments")]
    include_environments: bool,
    /// Print one JSON report to stdout
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct ExportArgs {
    /// Workspace folder (defaults to the nearest marker or current folder)
    #[arg(long, value_name = "DIR")]
    workspace: Option<PathBuf>,
    /// Absolute destination folder outside the workspace
    #[arg(long, value_name = "DIR")]
    destination: PathBuf,
    /// Print one JSON report to stdout
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct SchemaArgs {
    /// Print JSON (schema output is always JSON)
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct RunArgs {
    /// Request file or folder to run
    #[arg(value_name = "TARGET")]
    target: String,
    /// Workspace folder (defaults to the nearest marker from the current folder)
    #[arg(long, value_name = "DIR")]
    workspace: Option<PathBuf>,
    /// Environment to use
    #[arg(long, value_name = "NAME")]
    env: Option<String>,
    /// Override a variable with KEY=VALUE; may be repeated
    #[arg(long = "var", value_name = "KEY=VALUE")]
    vars: Vec<String>,
    /// Print one JSON report to stdout
    #[arg(long)]
    json: bool,
    /// Stop after the first failed request
    #[arg(long)]
    fail_fast: bool,
}

#[derive(Debug, Args)]
struct McpArgs {
    /// Workspace folder (or discover the nearest workspace marker)
    #[arg(long, value_name = "DIR")]
    workspace: Option<PathBuf>,
    /// Expose inspection tools only (disable request execution)
    #[arg(long)]
    read_only: bool,
}

/// Process environment captured before running the CLI.
///
/// Tests construct this directly instead of mutating process-global env vars.
#[derive(Debug, Clone)]
pub struct CliEnvironment {
    pub cwd: PathBuf,
    pub stdout_is_terminal: bool,
    pub stderr_is_terminal: bool,
    pub no_color: bool,
}

impl CliEnvironment {
    /// Detect the real process environment.
    pub fn detect() -> std::io::Result<Self> {
        Ok(Self {
            cwd: std::env::current_dir()?,
            stdout_is_terminal: std::io::stdout().is_terminal(),
            stderr_is_terminal: std::io::stderr().is_terminal(),
            no_color: std::env::var_os("NO_COLOR").is_some(),
        })
    }
}

/// Run the CLI with process arguments and real standard streams.
pub fn run_from_env() -> i32 {
    let environment = match CliEnvironment::detect() {
        Ok(environment) => environment,
        Err(error) => {
            let mut stderr = std::io::stderr();
            let _ = writeln!(stderr, "error: failed to read the current folder: {error}");
            return 3;
        }
    };
    let color_out = environment.stdout_is_terminal && !environment.no_color;
    let color_err = environment.stderr_is_terminal && !environment.no_color;
    let mut stdout = anstream::AutoStream::new(
        std::io::stdout(),
        if color_out {
            anstream::ColorChoice::AlwaysAnsi
        } else {
            anstream::ColorChoice::Never
        },
    );
    let mut stderr = anstream::AutoStream::new(
        std::io::stderr(),
        if color_err {
            anstream::ColorChoice::AlwaysAnsi
        } else {
            anstream::ColorChoice::Never
        },
    );
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    run(args, &mut stdout, &mut stderr, &environment)
}

/// Run the CLI with injected arguments and streams.
///
/// `args` are the command arguments without the program name. The return value
/// is the process exit code: 0 success, 1 request failures, 2 setup errors,
/// 3 internal or output write failures.
pub fn run<I, S>(
    args: I,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
    environment: &CliEnvironment,
) -> i32
where
    I: IntoIterator<Item = S>,
    S: Into<OsString>,
{
    let args = std::iter::once(OsString::from("ferro")).chain(args.into_iter().map(Into::into));
    let cli = match Cli::try_parse_from(args) {
        Ok(cli) => cli,
        Err(error) => {
            let use_stderr = error.use_stderr();
            let color = if use_stderr {
                environment.stderr_is_terminal && !environment.no_color
            } else {
                environment.stdout_is_terminal && !environment.no_color
            };
            let mut text = if color {
                error.render().ansi().to_string()
            } else {
                error.render().to_string()
            };
            if !text.ends_with('\n') {
                text.push('\n');
            }
            let target: &mut dyn Write = if use_stderr { stderr } else { stdout };
            if !write_text(target, &text) {
                return 3;
            }
            return error.exit_code();
        }
    };

    match cli.command {
        Command::Run(args) => run_command(args, stdout, stderr, environment),
        Command::Import(args) => import_command(args, stdout, stderr, environment),
        Command::Export(args) => export_command(args, stdout, stderr, environment),
        Command::Schema(args) => schema_command(args, stdout),
        Command::Mcp(args) => mcp_command(args, stderr, environment),
    }
}

fn run_command(
    args: RunArgs,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
    environment: &CliEnvironment,
) -> i32 {
    let overrides = match parse_variable_overrides(&args.vars) {
        Ok(overrides) => overrides,
        Err(error) => return fail_setup(&error, args.json, stdout, stderr, environment),
    };
    let context =
        match WorkspaceContext::discover(args.workspace.as_deref(), &environment.cwd, true) {
            Ok(context) => context,
            Err(error) => return fail_setup(&error, args.json, stdout, stderr, environment),
        };
    let options = RunOptions {
        env: args.env,
        overrides,
        fail_fast: args.fail_fast,
        limits: HeadlessConfig::default(),
    };
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            let failure = FerroError::new(ErrorCode::Internal, "Failed to start the async runtime")
                .with_detail(error.to_string());
            return fail_internal(&failure, args.json, stdout, stderr, environment);
        }
    };
    let report = match runtime.block_on(run_target(&context, &args.target, &options)) {
        Ok(report) => report,
        Err(error) => {
            return fail_setup(&error.into_inner(), args.json, stdout, stderr, environment);
        }
    };

    if args.json {
        let Some(mut json) = json_pretty(&report) else {
            return 3;
        };
        json.push('\n');
        if !write_text(stdout, &json) {
            return 3;
        }
    } else {
        let color = environment.stdout_is_terminal && !environment.no_color;
        let rendered = output::render_report(&report, color);
        if !write_text(stdout, &rendered) {
            return 3;
        }
    }

    if report.ok { 0 } else { 1 }
}

fn mcp_command(args: McpArgs, stderr: &mut dyn Write, environment: &CliEnvironment) -> i32 {
    let color = environment.stderr_is_terminal && !environment.no_color;
    let context =
        match WorkspaceContext::discover(args.workspace.as_deref(), &environment.cwd, false) {
            Ok(context) => context,
            Err(error) => {
                let rendered = output::render_error(&error, color);
                if !write_text(stderr, &rendered) {
                    return 3;
                }
                return 2;
            }
        };
    match crate::mcp::run_stdio(context, args.read_only) {
        Ok(()) => 0,
        Err(error) => {
            let rendered = output::render_error(&error, color);
            if !write_text(stderr, &rendered) {
                return 3;
            }
            3
        }
    }
}

fn import_command(
    args: ImportArgs,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
    environment: &CliEnvironment,
) -> i32 {
    let context =
        match WorkspaceContext::discover(args.workspace.as_deref(), &environment.cwd, true) {
            Ok(context) => context,
            Err(error) => return fail_setup(&error, args.json, stdout, stderr, environment),
        };
    let destination = args.destination.unwrap_or_default();
    if let Err(error) = validate_import_destination(&context, &destination) {
        return fail_setup(&error, args.json, stdout, stderr, environment);
    }
    let source = if args.source.is_absolute() {
        args.source.clone()
    } else {
        environment.cwd.join(&args.source)
    };
    let (plan, format) = match parse_import_source(&source) {
        Ok(parsed) => parsed,
        Err(error) => return fail_setup(&error, args.json, stdout, stderr, environment),
    };
    let policy: ImportConflictPolicy = args.policy.into();
    let (report, exit_code) = if args.apply {
        let input = ImportApplyInput {
            import_id: "cli".to_owned(),
            destination,
            policy,
            include_environments: args.include_environments,
        };
        let result = match apply_with_files(context.files(), &plan, &input) {
            Ok(result) => result,
            Err(error) => return fail_setup(&error, args.json, stdout, stderr, environment),
        };
        let ok = result.errors.is_empty();
        let report = import_report(
            &plan,
            format,
            true,
            Some(policy),
            Some(args.include_environments),
            Some(result),
            ok,
        );
        (report, if ok { 0 } else { 1 })
    } else {
        let report = import_report(&plan, format, false, None, None, None, true);
        (report, 0)
    };

    if args.json {
        let Some(mut text) = json_pretty(&report) else {
            return 3;
        };
        text.push('\n');
        if !write_text(stdout, &text) {
            return 3;
        }
    } else {
        let color = environment.stdout_is_terminal && !environment.no_color;
        let rendered = output::render_import_report(&report, color);
        if !write_text(stdout, &rendered) {
            return 3;
        }
    }
    exit_code
}

fn validate_import_destination(
    context: &WorkspaceContext,
    destination: &str,
) -> Result<(), FerroError> {
    if destination.is_empty() {
        return Ok(());
    }
    let path = context.files().guard().resolve_existing(destination)?;
    let metadata = fs::metadata(&path).map_err(|error| {
        io_error(
            "Failed to inspect the import destination",
            display_path(&path),
            &error,
        )
    })?;
    if !metadata.is_dir() {
        return Err(FerroError::new(
            ErrorCode::PathNotAllowed,
            "The import destination is not a folder",
        )
        .with_path(destination.to_owned()));
    }
    Ok(())
}

fn parse_import_source(source: &Path) -> Result<(ImportPlan, String), FerroError> {
    let metadata = fs::metadata(source).map_err(|error| match error.kind() {
        ErrorKind::NotFound => {
            FerroError::new(ErrorCode::NotFound, "The import source was not found")
                .with_path(display_path(source))
        }
        _ => io_error(
            "Failed to inspect the import source",
            display_path(source),
            &error,
        ),
    })?;
    if metadata.is_dir() && ferro::is_ferro_export_dir(source) {
        let plan = ferro::parse_export_dir(source)?;
        return Ok((plan, "ferro".to_owned()));
    }
    let plan = crate::import::parse_file(source)?;
    let format = serde_json::to_value(plan.format)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_else(|| "unknown".to_owned());
    Ok((plan, format))
}

#[allow(clippy::too_many_arguments)]
fn import_report(
    plan: &ImportPlan,
    format: String,
    applied: bool,
    policy: Option<ImportConflictPolicy>,
    include_environments: Option<bool>,
    result: Option<ImportResult>,
    ok: bool,
) -> ImportCliReport {
    ImportCliReport {
        schema_version: CLIENT_REPORT_SCHEMA_VERSION,
        ok,
        applied,
        format,
        source_name: plan.source_name.clone(),
        request_count: u32::try_from(plan.requests.len()).unwrap_or(u32::MAX),
        folder_count: u32::try_from(plan.folders.len()).unwrap_or(u32::MAX),
        folders: plan.folders.clone(),
        environments: plan
            .environments
            .iter()
            .map(|environment| environment.name.clone())
            .collect(),
        warnings: plan.warnings.clone(),
        policy,
        include_environments,
        result,
    }
}

fn export_command(
    args: ExportArgs,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
    environment: &CliEnvironment,
) -> i32 {
    let context =
        match WorkspaceContext::discover(args.workspace.as_deref(), &environment.cwd, true) {
            Ok(context) => context,
            Err(error) => return fail_setup(&error, args.json, stdout, stderr, environment),
        };
    let destination = display_path(&args.destination);
    let outcome = match ferro::export_workspace(context.files(), context.name(), &args.destination)
    {
        Ok(outcome) => outcome,
        Err(error) => return fail_setup(&error, args.json, stdout, stderr, environment),
    };
    let report = ExportCliReport {
        schema_version: CLIENT_REPORT_SCHEMA_VERSION,
        ok: true,
        workspace: context.name().to_owned(),
        request_count: outcome.request_count,
        folder_count: outcome.folder_count,
        environments: outcome.environments,
        secrets_included: false,
        files: outcome.files,
    };

    if args.json {
        let Some(mut text) = json_pretty(&report) else {
            return 3;
        };
        text.push('\n');
        if !write_text(stdout, &text) {
            return 3;
        }
    } else {
        let color = environment.stdout_is_terminal && !environment.no_color;
        let rendered = output::render_export_report(&report, &destination, color);
        if !write_text(stdout, &rendered) {
            return 3;
        }
    }
    0
}

fn schema_command(args: SchemaArgs, stdout: &mut dyn Write) -> i32 {
    let _ = args.json;
    let document = schema_document();
    let Some(mut text) = json_pretty(&document) else {
        return 3;
    };
    text.push('\n');
    if !write_text(stdout, &text) {
        return 3;
    }
    0
}

const CLIENT_REPORT_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportCliReport {
    schema_version: u32,
    ok: bool,
    applied: bool,
    format: String,
    source_name: String,
    request_count: u32,
    folder_count: u32,
    folders: Vec<String>,
    environments: Vec<String>,
    warnings: Vec<ImportWarning>,
    #[serde(skip_serializing_if = "Option::is_none")]
    policy: Option<ImportConflictPolicy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    include_environments: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<ImportResult>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportCliReport {
    schema_version: u32,
    ok: bool,
    workspace: String,
    request_count: u32,
    folder_count: u32,
    environments: Vec<String>,
    secrets_included: bool,
    files: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SchemaDocument {
    schema_version: u32,
    tool: &'static str,
    version: &'static str,
    commands: Vec<SchemaCommand>,
    schemas: Vec<SchemaEntry>,
}

#[derive(Debug, Serialize)]
struct SchemaCommand {
    name: &'static str,
    usage: &'static str,
    description: &'static str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SchemaEntry {
    name: &'static str,
    schema_version: u32,
}

fn schema_document() -> SchemaDocument {
    SchemaDocument {
        schema_version: CLIENT_REPORT_SCHEMA_VERSION,
        tool: "ferro",
        version: env!("CARGO_PKG_VERSION"),
        commands: vec![
            SchemaCommand {
                name: "run",
                usage: "ferro run <TARGET> [--workspace DIR] [--env NAME] [--var KEY=VALUE]... [--json] [--fail-fast]",
                description: "Run one request file or a folder of requests",
            },
            SchemaCommand {
                name: "import",
                usage: "ferro import <SOURCE> [--workspace DIR] [--destination DIR] [--policy skip|overwrite|rename] [--apply] [--include-environments] [--json]",
                description: "Preview or apply an import from a file or folder",
            },
            SchemaCommand {
                name: "export",
                usage: "ferro export --destination DIR [--workspace DIR] [--json]",
                description: "Export the workspace as canonical plain-text files",
            },
            SchemaCommand {
                name: "schema",
                usage: "ferro schema [--json]",
                description: "Print the CLI command and report schema document",
            },
            SchemaCommand {
                name: "mcp",
                usage: "ferro mcp [--workspace DIR] [--read-only]",
                description: "Serve the Model Context Protocol over stdio",
            },
        ],
        schemas: vec![
            SchemaEntry {
                name: "runReport",
                schema_version: CLIENT_REPORT_SCHEMA_VERSION,
            },
            SchemaEntry {
                name: "importPreview",
                schema_version: CLIENT_REPORT_SCHEMA_VERSION,
            },
            SchemaEntry {
                name: "importApplyReport",
                schema_version: CLIENT_REPORT_SCHEMA_VERSION,
            },
            SchemaEntry {
                name: "exportReport",
                schema_version: CLIENT_REPORT_SCHEMA_VERSION,
            },
            SchemaEntry {
                name: "errorReport",
                schema_version: CLIENT_REPORT_SCHEMA_VERSION,
            },
        ],
    }
}

fn fail_setup(
    error: &FerroError,
    json: bool,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
    environment: &CliEnvironment,
) -> i32 {
    if json {
        let report = ErrorReport::from_error(error);
        let Some(mut text) = json_pretty(&report) else {
            return 3;
        };
        text.push('\n');
        if !write_text(stdout, &text) {
            return 3;
        }
    } else {
        let color = environment.stderr_is_terminal && !environment.no_color;
        let rendered = output::render_error(error, color);
        if !write_text(stderr, &rendered) {
            return 3;
        }
    }
    2
}

fn fail_internal(
    error: &FerroError,
    json: bool,
    stdout: &mut dyn Write,
    stderr: &mut dyn Write,
    environment: &CliEnvironment,
) -> i32 {
    if json {
        let report = ErrorReport::from_error(error);
        if let Some(mut text) = json_pretty(&report) {
            text.push('\n');
            let _ = write_text(stdout, &text);
        }
    } else {
        let color = environment.stderr_is_terminal && !environment.no_color;
        let rendered = output::render_error(error, color);
        let _ = write_text(stderr, &rendered);
    }
    3
}

fn json_pretty<T: serde::Serialize>(value: &T) -> Option<String> {
    serde_json::to_string_pretty(value).ok()
}

fn write_text(stream: &mut dyn Write, text: &str) -> bool {
    stream.write_all(text.as_bytes()).is_ok() && stream.flush().is_ok()
}

#[cfg(test)]
mod tests {
    use std::io::Read;
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::thread;

    use serde_json::Value;

    use super::*;

    struct Captured {
        code: i32,
        stdout: String,
        stderr: String,
    }

    fn run_cli(args: &[&str], environment: &CliEnvironment) -> Captured {
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let code = run(args.iter().copied(), &mut stdout, &mut stderr, environment);
        Captured {
            code,
            stdout: String::from_utf8(stdout).expect("stdout utf8"),
            stderr: String::from_utf8(stderr).expect("stderr utf8"),
        }
    }

    fn plain_env(cwd: &std::path::Path) -> CliEnvironment {
        CliEnvironment {
            cwd: cwd.to_path_buf(),
            stdout_is_terminal: false,
            stderr_is_terminal: false,
            no_color: true,
        }
    }

    fn write_workspace(cwd: &std::path::Path) {
        let metadata = cwd.join(".ferroapi");
        std::fs::create_dir_all(&metadata).expect("metadata dir");
        std::fs::write(metadata.join("workspace.json"), r#"{"version":1}"#).expect("metadata");
    }

    struct TestServer {
        url: String,
        stop: Arc<AtomicBool>,
        handle: Option<thread::JoinHandle<()>>,
    }

    impl TestServer {
        fn start(status_line: &'static str, headers: &'static str, body: &'static str) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
            listener.set_nonblocking(true).expect("nonblocking");
            let url = format!("http://{}", listener.local_addr().expect("addr"));
            let stop = Arc::new(AtomicBool::new(false));
            let thread_stop = Arc::clone(&stop);
            let handle = thread::spawn(move || {
                while !thread_stop.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            let _ = stream.set_nonblocking(false);
                            let _ =
                                stream.set_read_timeout(Some(std::time::Duration::from_secs(2)));
                            let mut request_bytes = Vec::new();
                            let mut buffer = [0_u8; 1024];
                            loop {
                                match stream.read(&mut buffer) {
                                    Ok(0) => break,
                                    Ok(count) => {
                                        request_bytes.extend_from_slice(&buffer[..count]);
                                        if request_bytes
                                            .windows(4)
                                            .any(|window| window == b"\r\n\r\n")
                                        {
                                            break;
                                        }
                                    }
                                    Err(_) => break,
                                }
                            }
                            let response = format!(
                                "HTTP/1.1 {status_line}\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n{body}",
                                body.len()
                            );
                            use std::io::Write as _;
                            let _ = stream.write_all(response.as_bytes());
                            let _ = stream.flush();
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(std::time::Duration::from_millis(5));
                        }
                        Err(_) => break,
                    }
                }
            });
            Self {
                url,
                stop,
                handle: Some(handle),
            }
        }
    }

    impl Drop for TestServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    fn write_request(cwd: &std::path::Path, name: &str, url: &str) {
        if !cwd.join(".ferroapi/workspace.json").exists() {
            write_workspace(cwd);
        }
        let request = serde_json::json!({
            "version": 1,
            "method": "GET",
            "url": url,
        });
        std::fs::write(cwd.join(name), request.to_string()).expect("request");
    }

    #[test]
    fn help_exits_zero_on_stdout_without_color_by_default() {
        let directory = tempfile::tempdir().expect("cwd");
        let result = run_cli(&["run", "--help"], &plain_env(directory.path()));
        assert_eq!(result.code, 0);
        assert!(result.stdout.contains("Usage:"));
        assert!(result.stdout.contains("--fail-fast"));
        assert!(result.stderr.is_empty());
        assert!(!result.stdout.contains('\u{1b}'));
    }

    #[test]
    fn clap_usage_errors_exit_two_on_stderr() {
        let directory = tempfile::tempdir().expect("cwd");
        let result = run_cli(&["run"], &plain_env(directory.path()));
        assert_eq!(result.code, 2);
        assert!(result.stdout.is_empty());
        assert!(result.stderr.contains("Usage:"));
    }

    #[test]
    fn missing_target_is_a_json_setup_error_when_requested() {
        let directory = tempfile::tempdir().expect("cwd");
        write_workspace(directory.path());
        let result = run_cli(
            &["run", "missing.ferro.json", "--json"],
            &plain_env(directory.path()),
        );
        assert_eq!(result.code, 2);
        assert!(result.stderr.is_empty());
        assert!(!result.stdout.contains('\u{1b}'));
        let value: Value = serde_json::from_str(&result.stdout).expect("one json document");
        assert_eq!(value["schemaVersion"], 1);
        assert_eq!(value["ok"], false);
        assert_eq!(value["error"]["code"], "NOT_FOUND");
        assert!(value["error"]["message"].as_str().is_some());
    }

    #[test]
    fn setup_errors_use_stderr_in_human_mode() {
        let directory = tempfile::tempdir().expect("cwd");
        write_workspace(directory.path());
        let result = run_cli(&["run", "missing.ferro.json"], &plain_env(directory.path()));
        assert_eq!(result.code, 2);
        assert!(result.stdout.is_empty());
        assert!(result.stderr.contains("error [NOT_FOUND]"));
        assert!(result.stderr.contains("Workspace entry was not found"));
    }

    #[test]
    fn invalid_var_override_is_a_json_setup_error() {
        let directory = tempfile::tempdir().expect("cwd");
        write_workspace(directory.path());
        let result = run_cli(
            &["run", "req.ferro.json", "--var", "not-a-pair", "--json"],
            &plain_env(directory.path()),
        );
        assert_eq!(result.code, 2);
        assert!(result.stderr.is_empty());
        let value: Value = serde_json::from_str(&result.stdout).expect("json");
        assert_eq!(value["ok"], false);
        assert_eq!(value["error"]["code"], "INVALID_INPUT");
    }

    #[test]
    fn successful_run_prints_one_json_document_and_exits_zero() {
        let server = TestServer::start(
            "200 OK",
            "Content-Type: application/json\r\nX-Test: yes\r\n",
            "{\"ok\":true}",
        );
        let directory = tempfile::tempdir().expect("cwd");
        write_request(
            directory.path(),
            "req.ferro.json",
            &format!("{}/json", server.url),
        );
        let result = run_cli(
            &[
                "run",
                "req.ferro.json",
                "--workspace",
                directory.path().to_str().unwrap(),
                "--json",
            ],
            &plain_env(directory.path()),
        );
        assert_eq!(result.code, 0);
        assert!(result.stderr.is_empty());
        assert!(result.stdout.starts_with('{'));
        assert_eq!(result.stdout.matches("\"schemaVersion\"").count(), 1);
        let value: Value = serde_json::from_str(&result.stdout).expect("json");
        assert_eq!(value["schemaVersion"], 1);
        assert_eq!(value["ok"], true);
        assert_eq!(value["summary"]["total"], 1);
        assert_eq!(value["summary"]["succeeded"], 1);
        assert_eq!(value["summary"]["failed"], 0);
        assert_eq!(value["results"][0]["path"], "req.ferro.json");
        assert_eq!(value["results"][0]["ok"], true);
        assert_eq!(value["results"][0]["request"]["method"], "GET");
        assert_eq!(value["results"][0]["response"]["status"], 200);
        assert_eq!(
            value["results"][0]["response"]["body"]["preview"],
            "{\"ok\":true}"
        );
        assert!(value["results"][0].get("error").is_none());
    }

    #[test]
    fn http_error_status_prints_response_and_exits_one() {
        let server = TestServer::start(
            "500 Internal Server Error",
            "Content-Type: text/plain\r\n",
            "boom",
        );
        let directory = tempfile::tempdir().expect("cwd");
        write_request(
            directory.path(),
            "req.ferro.json",
            &format!("{}/error", server.url),
        );
        let result = run_cli(
            &[
                "run",
                "req.ferro.json",
                "--workspace",
                directory.path().to_str().unwrap(),
            ],
            &plain_env(directory.path()),
        );
        assert_eq!(result.code, 1);
        assert!(result.stderr.is_empty());
        assert!(result.stdout.contains("FAIL"));
        assert!(result.stdout.contains("500 Internal Server Error"));
        assert!(result.stdout.contains("boom"));
        assert!(
            result
                .stdout
                .contains("Summary: 0 succeeded, 1 failed, 1 total")
        );

        let json_result = run_cli(
            &[
                "run",
                "req.ferro.json",
                "--workspace",
                directory.path().to_str().unwrap(),
                "--json",
            ],
            &plain_env(directory.path()),
        );
        assert_eq!(json_result.code, 1);
        let value: Value = serde_json::from_str(&json_result.stdout).expect("json");
        assert_eq!(value["ok"], false);
        assert_eq!(value["results"][0]["ok"], false);
        assert_eq!(value["results"][0]["response"]["status"], 500);
        assert_eq!(value["results"][0]["response"]["body"]["preview"], "boom");
        assert!(value["results"][0].get("error").is_none());
    }

    #[test]
    fn human_output_shows_workspace_context_headers_and_truncation() {
        let server = TestServer::start(
            "200 OK",
            "Content-Type: text/plain\r\nX-Trace: abc\r\n",
            "hello world",
        );
        let directory = tempfile::tempdir().expect("cwd");
        write_workspace(directory.path());
        std::fs::write(
            directory.path().join(".ferroapi/workspace.json"),
            r#"{"version":1,"name":"Demo WS"}"#,
        )
        .expect("metadata");
        write_request(
            directory.path(),
            "req.ferro.json",
            &format!("{}/text", server.url),
        );
        let result = run_cli(
            &[
                "run",
                "req.ferro.json",
                "--workspace",
                directory.path().to_str().unwrap(),
            ],
            &plain_env(directory.path()),
        );
        assert_eq!(result.code, 0);
        assert!(result.stdout.contains("Workspace: Demo WS"));
        assert!(result.stdout.contains("Environment: none"));
        assert!(result.stdout.contains("Request: GET"));
        assert!(result.stdout.contains("Response: 200 OK"));
        assert!(result.stdout.contains("Headers:"));
        assert!(result.stdout.contains("x-trace: abc"));
        assert!(result.stdout.contains("Body: (text, 11 bytes total)"));
        assert!(result.stdout.contains("hello world"));
    }

    #[test]
    fn human_output_shows_truncation_note_and_item_errors() {
        use crate::headless::{
            ReportBody, ReportBodyKind, ReportError, ReportSize, ReportTiming, RequestResult,
            RequestSummary, ResponseReport, RunReport, RunSummary,
        };
        use crate::models::request::HttpMethod;
        use crate::models::response::BodyEncoding;

        let report = RunReport {
            schema_version: 1,
            ok: false,
            workspace: "Demo".to_owned(),
            environment: Some("dev".to_owned()),
            summary: RunSummary {
                total: 2,
                succeeded: 0,
                failed: 2,
            },
            results: vec![
                RequestResult {
                    path: "requests/big.ferro.json".to_owned(),
                    name: Some("big".to_owned()),
                    ok: false,
                    request: Some(RequestSummary {
                        method: HttpMethod::Get,
                        url: "https://api.test/big".to_owned(),
                    }),
                    response: Some(ResponseReport {
                        status: 500,
                        status_text: "Internal Server Error".to_owned(),
                        http_version: "HTTP/1.1".to_owned(),
                        headers: Vec::new(),
                        final_url: "https://api.test/big".to_owned(),
                        redirected: false,
                        timing: ReportTiming {
                            ttfb_ms: 3,
                            total_ms: 4,
                        },
                        size: ReportSize {
                            body_bytes: 42,
                            headers_bytes: 18,
                        },
                        content_type: Some("text/plain".to_owned()),
                        body: ReportBody {
                            kind: ReportBodyKind::Text,
                            encoding: BodyEncoding::Utf8,
                            preview: "first line".to_owned(),
                            preview_truncated: true,
                            total_bytes: 42,
                        },
                        redacted: true,
                    }),
                    error: None,
                },
                RequestResult {
                    path: "requests/missing.ferro.json".to_owned(),
                    name: Some("missing".to_owned()),
                    ok: false,
                    request: Some(RequestSummary {
                        method: HttpMethod::Post,
                        url: "https://api.test/missing".to_owned(),
                    }),
                    response: None,
                    error: Some(ReportError {
                        code: ErrorCode::InvalidInput,
                        message: "Missing environment variables".to_owned(),
                        detail: Some("token".to_owned()),
                        path: None,
                    }),
                },
            ],
        };
        let rendered = output::render_report(&report, false);
        assert!(rendered.contains("Workspace: Demo"));
        assert!(rendered.contains("Environment: dev"));
        assert!(rendered.contains("first line"));
        assert!(rendered.contains("Body: (text, truncated, 42 bytes total)"));
        assert!(rendered.contains("... (preview truncated)"));
        assert!(rendered.contains("Redacted: yes"));
        assert!(rendered.contains("Error [INVALID_INPUT]: Missing environment variables"));
        assert!(rendered.contains("Detail: token"));
        assert!(rendered.contains("Summary: 0 succeeded, 2 failed, 2 total"));
        assert!(!rendered.contains('\u{1b}'));
    }

    #[test]
    fn color_is_used_only_for_a_terminal_without_no_color() {
        let directory = tempfile::tempdir().expect("cwd");
        write_workspace(directory.path());

        let color_env = CliEnvironment {
            cwd: directory.path().to_path_buf(),
            stdout_is_terminal: true,
            stderr_is_terminal: true,
            no_color: false,
        };
        let colored = run_cli(&["run", "missing.ferro.json"], &color_env);
        assert_eq!(colored.code, 2);
        assert!(colored.stderr.contains('\u{1b}'));

        let no_color_env = CliEnvironment {
            no_color: true,
            ..color_env.clone()
        };
        let plain = run_cli(&["run", "missing.ferro.json"], &no_color_env);
        assert_eq!(plain.code, 2);
        assert!(!plain.stderr.contains('\u{1b}'));

        let non_tty_env = CliEnvironment {
            stdout_is_terminal: false,
            stderr_is_terminal: false,
            no_color: false,
            ..color_env
        };
        let plain = run_cli(&["run", "missing.ferro.json"], &non_tty_env);
        assert!(!plain.stderr.contains('\u{1b}'));

        let server = TestServer::start("200 OK", "Content-Type: text/plain\r\n", "ok");
        write_request(
            directory.path(),
            "req.ferro.json",
            &format!("{}/ok", server.url),
        );
        let colored_json = run_cli(
            &["run", "req.ferro.json", "--json"],
            &CliEnvironment {
                cwd: directory.path().to_path_buf(),
                stdout_is_terminal: true,
                stderr_is_terminal: true,
                no_color: false,
            },
        );
        assert_eq!(
            colored_json.code, 0,
            "stdout: {} stderr: {}",
            colored_json.stdout, colored_json.stderr
        );
        assert!(!colored_json.stdout.contains('\u{1b}'));
    }

    #[test]
    fn mcp_requires_workspace_and_fails_setup_when_no_marker_exists() {
        let directory = tempfile::tempdir().expect("cwd");
        let result = run_cli(&["mcp"], &plain_env(directory.path()));
        assert_eq!(result.code, 2);
        assert!(result.stdout.is_empty());
        assert!(result.stderr.contains("NO_WORKSPACE"));
        assert!(!directory.path().join(".ferroapi").exists());

        let missing = directory.path().join("nope");
        let result = run_cli(
            &["mcp", "--workspace", missing.to_str().unwrap()],
            &plain_env(directory.path()),
        );
        assert_eq!(result.code, 2);
        assert!(result.stderr.contains("error"));
    }

    #[test]
    fn run_uses_marker_discovery_from_a_subfolder() {
        let server = TestServer::start("200 OK", "Content-Type: text/plain\r\n", "ok");
        let root = tempfile::tempdir().expect("root");
        write_workspace(root.path());
        let sub = root.path().join("api");
        std::fs::create_dir_all(&sub).expect("sub");
        std::fs::write(
            sub.join("req.ferro.json"),
            serde_json::json!({"version": 1, "method": "GET", "url": format!("{}/ok", server.url)})
                .to_string(),
        )
        .expect("request");
        let result = run_cli(&["run", "req.ferro.json", "--json"], &plain_env(&sub));
        assert_eq!(result.code, 0);
        let value: Value = serde_json::from_str(&result.stdout).expect("json");
        assert_eq!(value["results"][0]["path"], "api/req.ferro.json");
    }
}
