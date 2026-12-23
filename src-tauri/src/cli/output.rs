//! Human-readable rendering for the `ferro` CLI.

use std::fmt::Write as _;

use anstyle::{AnsiColor, Color, Style};

use crate::error::{ErrorCode, FerroError};
use crate::headless::{ReportBodyKind, ReportError, RequestResult, RunReport};
use crate::models::request::HttpMethod;

use super::{ExportCliReport, ImportCliReport};

const BOLD: Style = Style::new().bold();
const DIM: Style = Style::new().dimmed();
const SUCCESS: Style = Style::new()
    .fg_color(Some(Color::Ansi(AnsiColor::Green)))
    .bold();
const FAILURE: Style = Style::new()
    .fg_color(Some(Color::Ansi(AnsiColor::Red)))
    .bold();

fn paint(style: Style, text: &str, color: bool) -> String {
    if color {
        format!("{style}{text}{style:#}")
    } else {
        text.to_owned()
    }
}

fn error_code_label(code: ErrorCode) -> String {
    serde_json::to_value(code)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_else(|| "INTERNAL".to_owned())
}

fn method_label(method: HttpMethod) -> &'static str {
    match method {
        HttpMethod::Get => "GET",
        HttpMethod::Post => "POST",
        HttpMethod::Put => "PUT",
        HttpMethod::Patch => "PATCH",
        HttpMethod::Delete => "DELETE",
        HttpMethod::Head => "HEAD",
        HttpMethod::Options => "OPTIONS",
    }
}

/// Render one fatal or setup error for a terminal.
pub fn render_error(error: &FerroError, color: bool) -> String {
    let mut output = String::new();
    let _ = writeln!(
        output,
        "{} [{}]: {}",
        paint(FAILURE, "error", color),
        error_code_label(error.code),
        error.message
    );
    if let Some(detail) = &error.detail {
        let _ = writeln!(output, "  detail: {detail}");
    }
    if let Some(path) = &error.path {
        let _ = writeln!(output, "  path: {path}");
    }
    output
}

/// Render a full run report for a terminal.
pub fn render_report(report: &RunReport, color: bool) -> String {
    let mut output = String::new();
    let _ = writeln!(
        output,
        "{} {}",
        paint(BOLD, "Workspace:", color),
        report.workspace
    );
    let _ = writeln!(
        output,
        "{} {}",
        paint(BOLD, "Environment:", color),
        report.environment.as_deref().unwrap_or("none")
    );
    output.push('\n');

    for (index, result) in report.results.iter().enumerate() {
        if index > 0 {
            output.push('\n');
        }
        render_result(result, color, &mut output);
    }

    output.push('\n');
    let summary = format!(
        "{} succeeded, {} failed, {} total",
        report.summary.succeeded, report.summary.failed, report.summary.total
    );
    let summary_style = if report.ok { SUCCESS } else { FAILURE };
    let _ = writeln!(
        output,
        "{} {}",
        paint(BOLD, "Summary:", color),
        paint(summary_style, &summary, color)
    );
    let _ = writeln!(
        output,
        "{}",
        paint(
            summary_style,
            if report.ok { "OK" } else { "Failed" },
            color
        )
    );
    output
}

fn render_result(result: &RequestResult, color: bool, output: &mut String) {
    let (label, label_style) = if result.ok {
        ("PASS", SUCCESS)
    } else {
        ("FAIL", FAILURE)
    };
    let title = result.name.as_deref().unwrap_or(&result.path);
    let mut line = format!(
        "{} {}",
        paint(label_style, label, color),
        paint(BOLD, title, color)
    );
    if result.name.is_some() {
        let _ = write!(
            line,
            " {}",
            paint(DIM, &format!("({})", result.path), color)
        );
    }
    let _ = writeln!(output, "{line}");

    if let Some(request) = &result.request {
        let _ = writeln!(
            output,
            "  Request: {} {}",
            method_label(request.method),
            request.url
        );
    }

    if let Some(response) = &result.response {
        let status_style = if response.status >= 400 {
            FAILURE
        } else {
            SUCCESS
        };
        let status = if response.status_text.is_empty() {
            response.status.to_string()
        } else {
            format!("{} {}", response.status, response.status_text)
        };
        let _ = writeln!(
            output,
            "  Response: {} ({})",
            paint(status_style, &status, color),
            response.http_version
        );
        if response.redirected {
            let _ = writeln!(output, "  Final URL: {}", response.final_url);
        }
        if response.redacted {
            let _ = writeln!(output, "  Redacted: yes");
        }
        let _ = writeln!(
            output,
            "  Timing: {} ms total ({} ms first byte)",
            response.timing.total_ms, response.timing.ttfb_ms
        );
        let _ = writeln!(
            output,
            "  Size: {} bytes body, {} bytes headers",
            response.size.body_bytes, response.size.headers_bytes
        );
        if !response.headers.is_empty() {
            let _ = writeln!(output, "  {}", paint(BOLD, "Headers:", color));
            for header in &response.headers {
                let _ = writeln!(output, "    {}: {}", header.name, header.value);
            }
        }
        render_body(response, color, output);
    }

    if let Some(error) = &result.error {
        render_report_error(error, color, output);
    }
}

fn render_body(response: &crate::headless::ResponseReport, color: bool, output: &mut String) {
    if response.body.kind == ReportBodyKind::Empty && response.body.preview.is_empty() {
        let _ = writeln!(output, "  {} empty", paint(BOLD, "Body:", color));
        return;
    }
    let kind = match response.body.kind {
        ReportBodyKind::Text => "text",
        ReportBodyKind::Binary => "base64",
        ReportBodyKind::Empty => "empty",
    };
    let mut note = kind.to_owned();
    if response.body.preview_truncated {
        note.push_str(", truncated");
    }
    note.push_str(&format!(", {} bytes total", response.body.total_bytes));
    let _ = writeln!(output, "  {} ({})", paint(BOLD, "Body:", color), note);
    if response.body.preview.is_empty() {
        let _ = writeln!(output, "    (preview empty)");
    } else {
        for line in response.body.preview.lines() {
            let _ = writeln!(output, "    {line}");
        }
    }
    if response.body.preview_truncated {
        let _ = writeln!(output, "    ... (preview truncated)");
    }
}

fn render_report_error(error: &ReportError, color: bool, output: &mut String) {
    let _ = writeln!(
        output,
        "  {} [{}]: {}",
        paint(FAILURE, "Error", color),
        error_code_label(error.code),
        error.message
    );
    if let Some(detail) = &error.detail {
        let _ = writeln!(output, "    Detail: {detail}");
    }
    if let Some(path) = &error.path {
        let _ = writeln!(output, "    Path: {path}");
    }
}

/// Render an import preview or apply report for a terminal.
pub fn render_import_report(report: &ImportCliReport, color: bool) -> String {
    let mut output = String::new();
    let _ = writeln!(
        output,
        "{} {}",
        paint(BOLD, "Source:", color),
        report.source_name
    );
    let _ = writeln!(
        output,
        "{} {}",
        paint(BOLD, "Format:", color),
        report.format
    );
    let _ = writeln!(
        output,
        "{} {}",
        paint(BOLD, "Requests:", color),
        report.request_count
    );
    let _ = writeln!(
        output,
        "{} {}",
        paint(BOLD, "Folders:", color),
        report.folder_count
    );
    if !report.folders.is_empty() {
        let _ = writeln!(output, "  {}", report.folders.join(", "));
    }
    if !report.environments.is_empty() {
        let _ = writeln!(
            output,
            "{} {}",
            paint(BOLD, "Environments:", color),
            report.environments.join(", ")
        );
    }
    for warning in &report.warnings {
        let _ = writeln!(
            output,
            "{} {}",
            paint(BOLD, "Warning:", color),
            warning.message
        );
        if !warning.path.is_empty() {
            let _ = writeln!(output, "  Path: {}", warning.path);
        }
    }

    if !report.applied {
        let _ = writeln!(output, "\n{}", paint(BOLD, "Preview only", color));
        let _ = writeln!(
            output,
            "Run the command again with --apply to write these files."
        );
        return output;
    }

    if let Some(result) = &report.result {
        output.push('\n');
        let _ = writeln!(
            output,
            "{} {}",
            paint(BOLD, "Created:", color),
            result.created
        );
        let _ = writeln!(
            output,
            "{} {}",
            paint(BOLD, "Overwritten:", color),
            result.overwritten
        );
        let _ = writeln!(
            output,
            "{} {}",
            paint(BOLD, "Skipped:", color),
            result.skipped
        );
        if !result.environments.is_empty() {
            let _ = writeln!(
                output,
                "{} {}",
                paint(BOLD, "Environments written:", color),
                result.environments.join(", ")
            );
        }
        if let Some(first) = &result.first_request {
            let _ = writeln!(output, "{} {}", paint(BOLD, "First request:", color), first);
        }
        for error in &result.errors {
            let _ = writeln!(
                output,
                "{} {}: {}",
                paint(FAILURE, "Error", color),
                error.path,
                error.message
            );
        }
        let status = if report.ok { "OK" } else { "Failed" };
        let status_style = if report.ok { SUCCESS } else { FAILURE };
        let _ = writeln!(
            output,
            "{} {}",
            paint(BOLD, "Result:", color),
            paint(status_style, status, color)
        );
    }
    output
}

/// Render an export report for a terminal.
pub fn render_export_report(report: &ExportCliReport, destination: &str, color: bool) -> String {
    let mut output = String::new();
    let _ = writeln!(
        output,
        "{} {}",
        paint(BOLD, "Workspace:", color),
        report.workspace
    );
    let _ = writeln!(
        output,
        "{} {}",
        paint(BOLD, "Destination:", color),
        destination
    );
    let _ = writeln!(
        output,
        "{} {}",
        paint(BOLD, "Requests:", color),
        report.request_count
    );
    let _ = writeln!(
        output,
        "{} {}",
        paint(BOLD, "Folders:", color),
        report.folder_count
    );
    let environments = if report.environments.is_empty() {
        "none".to_owned()
    } else {
        report.environments.join(", ")
    };
    let _ = writeln!(
        output,
        "{} {}",
        paint(BOLD, "Environments:", color),
        environments
    );
    let _ = writeln!(
        output,
        "{} {}",
        paint(BOLD, "Secrets:", color),
        if report.secrets_included {
            "included"
        } else {
            "not included"
        }
    );
    let _ = writeln!(
        output,
        "{} {}",
        paint(BOLD, "Files:", color),
        report.files.len()
    );
    output
}
