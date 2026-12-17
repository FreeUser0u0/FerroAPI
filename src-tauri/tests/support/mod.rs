//! Shared helpers for the Stage 4 CLI and MCP integration tests.
//!
//! Everything here is black-box: the tests spawn the real `ferro` binary and
//! talk to a small in-process HTTP server over loopback.

#![allow(dead_code)]

use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde_json::{Value, json};

/// Path to the real `ferro` binary built by Cargo for this integration test.
pub const BIN: &str = env!("CARGO_BIN_EXE_ferro");

pub struct CliRun {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub struct McpRun {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// Run the CLI in `cwd` with `args`, capturing plain piped output.
pub fn run_cli(cwd: &Path, args: &[&str]) -> CliRun {
    let output = Command::new(BIN)
        .args(args)
        .current_dir(cwd)
        .output()
        .expect("run the ferro binary");
    CliRun {
        code: output.status.code().unwrap_or(-1),
        stdout: String::from_utf8(output.stdout).expect("stdout is UTF-8"),
        stderr: String::from_utf8(output.stderr).expect("stderr is UTF-8"),
    }
}

/// Run `ferro mcp` with raw stdin bytes and capture its output.
pub fn run_mcp(cwd: &Path, workspace: Option<&Path>, read_only: bool, input: &[u8]) -> McpRun {
    let mut command = Command::new(BIN);
    command.arg("mcp");
    if let Some(workspace) = workspace {
        command.arg("--workspace").arg(workspace);
    }
    if read_only {
        command.arg("--read-only");
    }
    command
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = command.spawn().expect("spawn ferro mcp");
    let mut stdin = child.stdin.take().expect("child stdin");
    let data = input.to_vec();
    let writer = thread::spawn(move || {
        let _ = stdin.write_all(&data);
    });
    let output = child.wait_with_output().expect("wait for ferro mcp");
    writer.join().expect("stdin writer thread");
    McpRun {
        code: output.status.code().unwrap_or(-1),
        stdout: String::from_utf8(output.stdout).expect("stdout is UTF-8"),
        stderr: String::from_utf8(output.stderr).expect("stderr is UTF-8"),
    }
}

/// Join request lines into the newline-delimited stdin format.
pub fn lines_input(lines: &[String]) -> Vec<u8> {
    if lines.is_empty() {
        return Vec::new();
    }
    let mut input = lines.join("\n").into_bytes();
    input.push(b'\n');
    input
}

/// Parse stdout as pure compact JSON-RPC lines.
pub fn parse_messages(stdout: &str) -> Vec<Value> {
    if stdout.is_empty() {
        return Vec::new();
    }
    assert!(
        stdout.ends_with('\n'),
        "stdout must end with a newline: {stdout:?}"
    );
    assert!(
        !stdout.contains('\r'),
        "stdout must use LF line endings: {stdout:?}"
    );
    let body = stdout.strip_suffix('\n').expect("trailing newline");
    let mut messages = Vec::new();
    for line in body.split('\n') {
        assert!(!line.is_empty(), "stdout must not contain blank lines");
        let value: Value = serde_json::from_str(line)
            .unwrap_or_else(|error| panic!("invalid JSON-RPC line {line:?}: {error}"));
        let compact = serde_json::to_string(&value).expect("compact JSON");
        assert_eq!(line, compact, "stdout lines must be compact JSON");
        messages.push(value);
    }
    messages
}

pub fn has_ansi(text: &str) -> bool {
    text.contains('\u{1b}')
}

pub fn parse_json(stdout: &str) -> Value {
    serde_json::from_str(stdout).expect("one JSON document")
}

pub fn rpc(id: i64, method: &str, params: Option<Value>) -> String {
    let mut value = json!({"jsonrpc": "2.0", "id": id, "method": method});
    if let Some(params) = params {
        value["params"] = params;
    }
    serde_json::to_string(&value).expect("RPC JSON")
}

pub fn notification(method: &str) -> String {
    serde_json::to_string(&json!({"jsonrpc": "2.0", "method": method})).expect("notification JSON")
}

pub fn initialize(id: i64, version: &str) -> String {
    rpc(
        id,
        "initialize",
        Some(json!({
            "protocolVersion": version,
            "capabilities": {},
            "clientInfo": {"name": "stage4-tests", "version": "1.0"}
        })),
    )
}

pub fn legacy_call(id: i64, name: &str, arguments: Value) -> String {
    rpc(
        id,
        "tools/call",
        Some(json!({"name": name, "arguments": arguments})),
    )
}

pub fn modern_meta() -> Value {
    json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {}
    })
}

pub fn modern_rpc(id: i64, method: &str, mut params: Value) -> String {
    params
        .as_object_mut()
        .expect("modern params must be an object")
        .insert("_meta".to_owned(), modern_meta());
    rpc(id, method, Some(params))
}

pub fn modern_call(id: i64, name: &str, arguments: Value) -> String {
    modern_rpc(
        id,
        "tools/call",
        json!({"name": name, "arguments": arguments}),
    )
}

pub fn write_text(root: &Path, relative: &str, contents: &str) {
    let path = root.join(relative);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent folder");
    }
    fs::write(path, contents).expect("write fixture file");
}

pub fn write_json(root: &Path, relative: &str, value: &Value) {
    let contents = serde_json::to_string_pretty(value).expect("fixture JSON");
    write_text(root, relative, &contents);
}

pub fn write_workspace(root: &Path, name: &str, default_environment: Option<&str>) {
    let mut value = json!({"version": 1, "name": name});
    if let Some(default_environment) = default_environment {
        value["defaultEnvironment"] = json!(default_environment);
    }
    write_json(root, ".ferroapi/workspace.json", &value);
}

pub fn write_request(root: &Path, relative: &str, method: &str, url: &str, extra: Value) {
    let mut value = json!({"version": 1, "method": method, "url": url});
    if let (Some(target), Some(extra)) = (value.as_object_mut(), extra.as_object()) {
        for (key, item) in extra {
            target.insert(key.clone(), item.clone());
        }
    }
    write_json(root, relative, &value);
}

pub fn write_environment(
    root: &Path,
    name: &str,
    public: &[(&str, &str, bool)],
    secrets: &[(&str, &str, bool)],
) {
    let values: Vec<Value> = public
        .iter()
        .map(|(key, value, enabled)| json!({"key": key, "value": value, "enabled": enabled}))
        .collect();
    write_json(
        root,
        &format!(".ferroapi/environments/{name}.json"),
        &json!({"version": 1, "values": values}),
    );
    if !secrets.is_empty() {
        let values: Vec<Value> = secrets
            .iter()
            .map(|(key, value, enabled)| json!({"key": key, "value": value, "enabled": enabled}))
            .collect();
        write_json(
            root,
            &format!(".ferroapi/environments/{name}.secrets.json"),
            &json!({"version": 1, "values": values}),
        );
    }
}

/// Snapshot every file under `root` as relative `/` paths plus raw bytes.
pub fn snapshot(root: &Path) -> BTreeMap<String, Vec<u8>> {
    let mut files = BTreeMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(directory) = stack.pop() {
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(_) => continue,
        };
        for entry in entries {
            let entry = entry.expect("workspace entry");
            let path = entry.path();
            let relative = path
                .strip_prefix(root)
                .expect("relative path")
                .to_string_lossy()
                .replace('\\', "/");
            if entry.metadata().expect("entry metadata").is_dir() {
                stack.push(path);
            } else {
                files.insert(relative, fs::read(&path).expect("read snapshot file"));
            }
        }
    }
    files
}

#[derive(Clone)]
pub struct ResponseSpec {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl ResponseSpec {
    pub fn text(status: u16, body: impl Into<String>) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: body.into().into_bytes(),
        }
    }

    pub fn bytes(status: u16, body: Vec<u8>) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body,
        }
    }

    pub fn header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_owned(), value.to_owned()));
        self
    }
}

#[derive(Clone, Debug)]
pub struct RecordedRequest {
    pub method: String,
    pub target: String,
    pub path: String,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}

struct ServerState {
    routes: BTreeMap<String, ResponseSpec>,
    requests: Vec<RecordedRequest>,
}

/// Deterministic loopback HTTP server used instead of a mock framework.
pub struct TestServer {
    url: String,
    state: Arc<Mutex<ServerState>>,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl TestServer {
    pub fn start(routes: Vec<(&str, ResponseSpec)>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind test server");
        listener
            .set_nonblocking(true)
            .expect("non-blocking listener");
        let url = format!("http://{}", listener.local_addr().expect("server address"));
        let state = Arc::new(Mutex::new(ServerState {
            routes: routes
                .into_iter()
                .map(|(path, response)| (path.to_owned(), response))
                .collect(),
            requests: Vec::new(),
        }));
        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        let thread_state = Arc::clone(&state);
        let handle = thread::spawn(move || {
            while !thread_stop.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _)) => serve_connection(stream, &thread_state),
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(2));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            url,
            state,
            stop,
            handle: Some(handle),
        }
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn requests(&self) -> Vec<RecordedRequest> {
        self.state.lock().expect("server state").requests.clone()
    }

    pub fn request_count(&self) -> usize {
        self.state.lock().expect("server state").requests.len()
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

fn serve_connection(mut stream: std::net::TcpStream, state: &Arc<Mutex<ServerState>>) {
    // On Windows an accepted socket can inherit the listener's non-blocking mode.
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let Some(request) = read_request(&mut stream) else {
        return;
    };
    let response = {
        let mut state = state.lock().expect("server state");
        state.requests.push(request.clone());
        state.routes.get(&request.path).cloned()
    };
    let response = response.unwrap_or_else(|| ResponseSpec::text(404, "no route"));
    write_response(&mut stream, &response);
}

fn read_request(stream: &mut std::net::TcpStream) -> Option<RecordedRequest> {
    let mut buffer = Vec::new();
    let mut chunk = [0_u8; 8192];
    let header_end = loop {
        if let Some(position) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            break position;
        }
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
        if buffer.len() > 2 * 1024 * 1024 {
            return None;
        }
    };

    let head = std::str::from_utf8(&buffer[..header_end]).ok()?;
    let mut lines = head.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_owned();
    let target = parts.next()?.to_owned();
    let path = target
        .split('?')
        .next()
        .unwrap_or(target.as_str())
        .to_owned();
    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_owned());
        }
    }

    let content_length: usize = headers
        .get("content-length")
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    let body_start = header_end + 4;
    let mut body = buffer[body_start..].to_vec();
    while body.len() < content_length {
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    body.truncate(content_length);

    Some(RecordedRequest {
        method,
        target,
        path,
        headers,
        body,
    })
}

fn write_response(stream: &mut std::net::TcpStream, response: &ResponseSpec) {
    let reason = match response.status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        404 => "Not Found",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "",
    };
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nConnection: close\r\nContent-Length: {}\r\n",
        response.status,
        reason,
        response.body.len()
    );
    for (name, value) in &response.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    if stream.write_all(head.as_bytes()).is_err() {
        return;
    }
    for chunk in response.body.chunks(64 * 1024) {
        if stream.write_all(chunk).is_err() {
            return;
        }
    }
    let _ = stream.flush();
}

/// Convenience for tests that need a path as a UTF-8 argument.
pub fn path_arg(path: &Path) -> &str {
    path.to_str().expect("UTF-8 test path")
}

/// Keep a reference to a fixture root alive with its bytes for comparisons.
pub fn read_fixture(root: &Path, relative: &str) -> Vec<u8> {
    fs::read(root.join(relative)).expect("read fixture")
}

pub fn fixture_path(root: &Path, relative: &str) -> PathBuf {
    root.join(relative)
}
