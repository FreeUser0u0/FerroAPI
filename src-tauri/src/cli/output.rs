//! Human-readable rendering for the `ferro` CLI.

use std::fmt::Write as _;

use anstyle::{AnsiColor, Color, Style};

use crate::error::{ErrorCode, FerroError};
use crate::headless::{ReportBodyKind, ReportError, RequestResult, RunReport};
use crate::models::request::HttpMethod;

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
