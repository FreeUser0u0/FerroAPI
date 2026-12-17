//! Model Context Protocol server for the `ferro mcp` command.

mod execute;
mod inspect;
mod protocol;
mod server;
mod tools;

use std::io::{BufRead, Write};

use serde_json::Value;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::headless::WorkspaceContext;

use self::protocol::{LineOutcome, MAX_MESSAGE_BYTES};
use self::server::McpServer;

/// Serve MCP over newline-delimited JSON-RPC on stdin and stdout.
pub fn run_stdio(workspace: WorkspaceContext, read_only: bool) -> FerroResult<()> {
    let context = rooted_context(&workspace)?;
    let mut server = McpServer::new(context, read_only);
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let reader = std::io::BufReader::new(stdin.lock());
    let writer = stdout.lock();
    serve_streams(reader, writer, &mut server)
}

/// Reopen the workspace at its root so every MCP path resolves from the root.
fn rooted_context(workspace: &WorkspaceContext) -> FerroResult<WorkspaceContext> {
    WorkspaceContext::open(workspace.root())
}

fn serve_streams<R: BufRead, W: Write>(
    mut reader: R,
    mut writer: W,
    server: &mut McpServer,
) -> FerroResult<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| {
            FerroError::new(ErrorCode::Internal, "Failed to start the async runtime")
                .with_detail(error.to_string())
        })?;
    loop {
        let outcome =
            protocol::read_line_bounded(&mut reader, MAX_MESSAGE_BYTES).map_err(|error| {
                FerroError::new(ErrorCode::Io, "Failed to read from standard input")
                    .with_detail(error.to_string())
            })?;
        let line = match outcome {
            LineOutcome::Eof => return Ok(()),
            LineOutcome::Line(bytes) => bytes,
            LineOutcome::TooLong => {
                let error =
                    protocol::RpcError::invalid_request("Request exceeds the maximum message size");
                let response = protocol::error_response(Value::Null, &error);
                write_message(&mut writer, &response)?;
                continue;
            }
        };
        let Some(response) = runtime.block_on(server.handle_line(&line)) else {
            continue;
        };
        write_message(&mut writer, &response)?;
    }
}

fn write_message<W: Write>(writer: &mut W, message: &Value) -> FerroResult<()> {
    let bytes = protocol::encode_message(message).map_err(|error| {
        FerroError::new(ErrorCode::Internal, "Failed to encode a protocol message")
            .with_detail(error.to_string())
    })?;
    writer.write_all(&bytes).map_err(|error| {
        FerroError::new(ErrorCode::Io, "Failed to write to standard output")
            .with_detail(error.to_string())
    })?;
    writer.flush().map_err(|error| {
        FerroError::new(ErrorCode::Io, "Failed to flush standard output")
            .with_detail(error.to_string())
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::{BufReader, Cursor};

    use serde_json::json;

    use super::*;

    fn test_server() -> (tempfile::TempDir, McpServer) {
        let directory = tempfile::tempdir().expect("workspace");
        let metadata = directory.path().join(".ferroapi");
        fs::create_dir_all(&metadata).expect("metadata dir");
        fs::write(
            metadata.join("workspace.json"),
            r#"{"version":1,"name":"Stream Test"}"#,
        )
        .expect("metadata");
        let context = WorkspaceContext::open(directory.path()).expect("open");
        let server = McpServer::new(context, false);
        (directory, server)
    }

    #[test]
    fn serve_streams_handles_framing_errors_notifications_and_eof() {
        let (_directory, mut server) = test_server();
        let mut input = Vec::new();
        input.extend_from_slice(
            br#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}"#,
        );
        input.push(b'\n');
        input.extend_from_slice(br#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#);
        input.push(b'\n');
        input.extend_from_slice(b"   \r\n");
        input.extend_from_slice(br#"{broken"#);
        input.push(b'\n');
        input.extend_from_slice(b"{\"jsonrpc\":\"2.0\",\"id\":90,\"method\":\"ping\",\"pad\":\"");
        input.extend(std::iter::repeat_n(b'x', MAX_MESSAGE_BYTES));
        input.extend_from_slice(b"\"}\n");
        input.extend_from_slice(br#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#);
        input.push(b'\n');
        input.extend_from_slice(br#"{"jsonrpc":"2.0","id":3,"method":"tools/list"}"#);

        let mut output = Vec::new();
        let mut reader = BufReader::new(Cursor::new(input));
        serve_streams(&mut reader, &mut output, &mut server).expect("serve");

        assert_eq!(output.last(), Some(&b'\n'));
        let text = String::from_utf8(output).expect("utf8 output");
        let lines: Vec<&str> = text
            .strip_suffix('\n')
            .expect("trailing newline")
            .split('\n')
            .collect();
        assert_eq!(lines.len(), 5);
        let messages: Vec<Value> = lines
            .iter()
            .map(|line| serde_json::from_str(line).expect("json line"))
            .collect();
        assert_eq!(messages[0]["id"], 1);
        assert_eq!(messages[0]["result"]["protocolVersion"], "2025-11-25");
        assert!(messages[0]["result"].get("resultType").is_none());
        assert_eq!(messages[1]["id"], Value::Null);
        assert_eq!(messages[1]["error"]["code"], -32700);
        assert_eq!(messages[2]["id"], Value::Null);
        assert_eq!(messages[2]["error"]["code"], -32600);
        assert_eq!(messages[3]["id"], 2);
        assert_eq!(messages[3]["result"], json!({}));
        assert_eq!(messages[4]["id"], 3);
        assert_eq!(
            messages[4]["result"]["tools"]
                .as_array()
                .expect("tools")
                .len(),
            4
        );
        for (line, message) in lines.iter().zip(&messages) {
            assert!(!line.is_empty());
            assert!(!line.contains('\r'));
            assert_eq!(*line, serde_json::to_string(message).expect("compact"));
        }
    }

    #[test]
    fn serve_streams_returns_ok_on_empty_input() {
        let (_directory, mut server) = test_server();
        let mut output = Vec::new();
        let mut reader = BufReader::new(Cursor::new(Vec::new()));
        serve_streams(&mut reader, &mut output, &mut server).expect("serve");
        assert!(output.is_empty());
    }
}
