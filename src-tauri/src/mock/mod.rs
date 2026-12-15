//! Small HTTP/1.1 mock server built directly on tokio.
//!
//! Only plain HTTP is required. Each connection handles one request and closes,
//! which keeps the implementation small and predictable for local mock routes.

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use parking_lot::{Mutex, RwLock};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::models::mock::{MockLogEntry, MockRoute, MockStatus};
use crate::models::request::HttpMethod;
use crate::storage::now_millis;

/// Newest mock log entries kept in memory.
pub const MAX_LOG_ENTRIES: usize = 200;

const MAX_REQUEST_BYTES: usize = 64 * 1024;
const SOCKET_TIMEOUT: Duration = Duration::from_secs(15);

/// One validated mock route compiled for matching.
#[derive(Debug, Clone)]
struct CompiledRoute {
    name: String,
    method: HttpMethod,
    segments: Vec<Segment>,
    param_count: usize,
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    delay_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Segment {
    Literal(String),
    Param,
}

pub struct RunningServer {
    host: String,
    port: u16,
    started_at: u64,
    routes: Arc<RwLock<Vec<CompiledRoute>>>,
    log: Arc<Mutex<VecDeque<MockLogEntry>>>,
    request_count: Arc<AtomicU64>,
    token: CancellationToken,
    task: JoinHandle<()>,
}

/// Owns the optional running mock server.
#[derive(Default)]
pub struct MockServer {
    running: Option<RunningServer>,
}

impl MockServer {
    /// Current status, either running or idle.
    pub fn status(&self) -> MockStatus {
        let Some(running) = &self.running else {
            return MockStatus::stopped();
        };
        MockStatus {
            running: true,
            host: Some(running.host.clone()),
            port: Some(running.port),
            route_count: u32::try_from(running.routes.read().len()).unwrap_or(u32::MAX),
            request_count: running.request_count.load(Ordering::Relaxed),
            started_at: Some(running.started_at),
        }
    }

    /// Newest log entries, newest first.
    pub fn log(&self) -> Vec<MockLogEntry> {
        let Some(running) = &self.running else {
            return Vec::new();
        };
        running.log.lock().iter().cloned().collect()
    }

    /// Empty the in-memory log without stopping the server.
    pub fn clear_log(&self) {
        if let Some(running) = &self.running {
            running.log.lock().clear();
            running.request_count.store(0, Ordering::Relaxed);
        }
    }

    /// Whether a server is currently running.
    pub fn is_running(&self) -> bool {
        self.running.is_some()
    }

    /// Bind and start serving the compiled routes.
    ///
    /// Starting while already running is a no-op that returns the current
    /// status. A bind failure leaves the server stopped.
    pub async fn start(
        &mut self,
        host: &str,
        port: u16,
        routes: Vec<(String, MockRoute)>,
    ) -> FerroResult<MockStatus> {
        if self.running.is_some() {
            return Ok(self.status());
        }
        let listener = TcpListener::bind((host, port)).await.map_err(|error| {
            FerroError::new(ErrorCode::Io, "Failed to bind the mock server")
                .with_detail(error.to_string())
                .with_path(format!("{host}:{port}"))
        })?;
        self.start_with_listener(host, listener, routes)
    }

    /// Start with a listener bound by the caller, without awaiting.
    ///
    /// The command layer uses this so it never holds the state lock across an
    /// await point.
    pub fn start_with_listener(
        &mut self,
        host: &str,
        listener: TcpListener,
        routes: Vec<(String, MockRoute)>,
    ) -> FerroResult<MockStatus> {
        if self.running.is_some() {
            return Ok(self.status());
        }
        let address = listener.local_addr().map_err(|error| {
            FerroError::new(ErrorCode::Io, "Failed to read the mock server address")
                .with_detail(error.to_string())
        })?;
        let compiled = compile_routes(routes)?;
        let route_count = u32::try_from(compiled.len()).unwrap_or(u32::MAX);
        let routes = Arc::new(RwLock::new(compiled));
        let log = Arc::new(Mutex::new(VecDeque::new()));
        let request_count = Arc::new(AtomicU64::new(0));
        let next_id = Arc::new(AtomicU64::new(1));
        let token = CancellationToken::new();
        let task = tokio::spawn(accept_loop(
            listener,
            Arc::clone(&routes),
            Arc::clone(&log),
            Arc::clone(&request_count),
            Arc::clone(&next_id),
            token.clone(),
        ));
        self.running = Some(RunningServer {
            host: host.to_owned(),
            port: address.port(),
            started_at: now_millis(),
            routes,
            log,
            request_count,
            token,
            task,
        });
        let mut status = self.status();
        status.route_count = route_count;
        Ok(status)
    }

    /// Replace the active routes. Idle servers return the stopped status.
    pub fn reload(&self, routes: Vec<(String, MockRoute)>) -> FerroResult<MockStatus> {
        let Some(running) = &self.running else {
            return Ok(MockStatus::stopped());
        };
        let compiled = compile_routes(routes)?;
        *running.routes.write() = compiled;
        Ok(self.status())
    }

    /// Take the running server out so it can be shut down without holding the
    /// state lock across an await.
    pub fn take_running(&mut self) -> Option<RunningServer> {
        self.running.take()
    }
}

impl RunningServer {
    /// Cancel the listener and wait for the accept loop to finish.
    pub async fn stop(self) {
        self.token.cancel();
        let _ = self.task.await;
    }
}

fn compile_routes(routes: Vec<(String, MockRoute)>) -> FerroResult<Vec<CompiledRoute>> {
    let mut compiled = Vec::with_capacity(routes.len());
    for (name, route) in routes {
        route.validate()?;
        if !route.enabled {
            continue;
        }
        let normalized = route.normalized_path();
        let mut segments = Vec::new();
        let mut param_count = 0;
        for segment in normalized.split('/').filter(|segment| !segment.is_empty()) {
            if segment.starts_with(':') {
                segments.push(Segment::Param);
                param_count += 1;
            } else {
                segments.push(Segment::Literal(segment.to_owned()));
            }
        }
        compiled.push(CompiledRoute {
            name,
            method: route.method,
            segments,
            param_count,
            status: route.status,
            headers: route
                .headers
                .iter()
                .filter(|header| header.enabled)
                .map(|header| (header.key.clone(), header.value.clone()))
                .collect(),
            body: route.body.into_bytes(),
            delay_ms: route.delay_ms,
        });
    }
    Ok(compiled)
}

async fn accept_loop(
    listener: TcpListener,
    routes: Arc<RwLock<Vec<CompiledRoute>>>,
    log: Arc<Mutex<VecDeque<MockLogEntry>>>,
    request_count: Arc<AtomicU64>,
    next_id: Arc<AtomicU64>,
    token: CancellationToken,
) {
    loop {
        tokio::select! {
            biased;
            () = token.cancelled() => break,
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _peer)) => {
                        tokio::spawn(handle_connection(
                            stream,
                            Arc::clone(&routes),
                            Arc::clone(&log),
                            Arc::clone(&request_count),
                            Arc::clone(&next_id),
                            token.clone(),
                        ));
                    }
                    Err(error) => {
                        log::warn!("Mock server accept failed: {error}");
                    }
                }
            }
        }
    }
}

async fn handle_connection(
    mut stream: TcpStream,
    routes: Arc<RwLock<Vec<CompiledRoute>>>,
    log: Arc<Mutex<VecDeque<MockLogEntry>>>,
    request_count: Arc<AtomicU64>,
    next_id: Arc<AtomicU64>,
    token: CancellationToken,
) {
    let started = Instant::now();
    let Some(request) = read_request(&mut stream).await else {
        return;
    };
    request_count.fetch_add(1, Ordering::Relaxed);

    let method = method_from_str(&request.method);
    let mut matched: Option<CompiledRoute> = None;
    if let Some(method) = method {
        matched = find_route(&routes.read(), method, &request.path).cloned();
    }

    let response = if let Some(route) = &matched {
        if route.delay_ms > 0 {
            tokio::select! {
                biased;
                () = token.cancelled() => return,
                () = tokio::time::sleep(Duration::from_millis(route.delay_ms)) => {}
            }
        }
        Response {
            status: route.status,
            headers: route.headers.clone(),
            body: if method == Some(HttpMethod::Head) {
                Vec::new()
            } else {
                route.body.clone()
            },
            content_length: route.body.len(),
            content_type: Some("text/plain; charset=utf-8"),
        }
    } else {
        let message = format!("No mock route matches {} {}", request.method, request.path);
        let body = serde_json::json!({ "error": message })
            .to_string()
            .into_bytes();
        Response {
            status: 404,
            headers: Vec::new(),
            content_length: body.len(),
            body,
            content_type: Some("application/json"),
        }
    };

    if let Some(route) = &matched {
        log::debug!(
            "Mock route {route_name} matched {method} {path}",
            route_name = route.name,
            method = request.method,
            path = request.path
        );
    }

    let status = response.status;
    let written = write_response(&mut stream, &response).await;
    if written.is_err() {
        return;
    }
    let entry = MockLogEntry {
        id: next_id.fetch_add(1, Ordering::Relaxed),
        timestamp: now_millis(),
        method: request.method,
        path: request.path,
        status,
        duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        route: matched.map(|route| route.name),
    };
    let mut log = log.lock();
    log.push_front(entry);
    while log.len() > MAX_LOG_ENTRIES {
        log.pop_back();
    }
}

struct ParsedRequest {
    method: String,
    path: String,
}

async fn read_request(stream: &mut TcpStream) -> Option<ParsedRequest> {
    let mut buffer = Vec::with_capacity(1024);
    let mut chunk = [0_u8; 1024];
    loop {
        let read = match tokio::time::timeout(SOCKET_TIMEOUT, stream.read(&mut chunk)).await {
            Ok(Ok(read)) => read,
            _ => return None,
        };
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
        if buffer.len() > MAX_REQUEST_BYTES {
            return None;
        }
        if let Some(position) = find_header_end(&buffer) {
            buffer.truncate(position);
            break;
        }
    }
    let text = std::str::from_utf8(&buffer).ok()?;
    let mut lines = text.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_ascii_uppercase();
    let target = parts.next()?;
    if method.is_empty() || target.is_empty() {
        return None;
    }
    let raw_path = target.split(['?', '#']).next().unwrap_or(target);
    let path = normalize_request_path(raw_path);
    Some(ParsedRequest { method, path })
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer.windows(4).position(|window| window == b"\r\n\r\n")
}

fn normalize_request_path(raw: &str) -> String {
    let decoded = percent_decode(raw);
    let trimmed = decoded.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && let (Some(high), Some(low)) =
                (hex_value(bytes[index + 1]), hex_value(bytes[index + 2]))
        {
            out.push(high << 4 | low);
            index += 3;
            continue;
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn method_from_str(method: &str) -> Option<HttpMethod> {
    match method {
        "GET" => Some(HttpMethod::Get),
        "POST" => Some(HttpMethod::Post),
        "PUT" => Some(HttpMethod::Put),
        "PATCH" => Some(HttpMethod::Patch),
        "DELETE" => Some(HttpMethod::Delete),
        "HEAD" => Some(HttpMethod::Head),
        "OPTIONS" => Some(HttpMethod::Options),
        _ => None,
    }
}

fn find_route<'a>(
    routes: &'a [CompiledRoute],
    method: HttpMethod,
    path: &str,
) -> Option<&'a CompiledRoute> {
    let request_segments: Vec<&str> = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    let mut best: Option<&CompiledRoute> = None;
    for route in routes {
        if route.method != method {
            continue;
        }
        if !segments_match(&route.segments, &request_segments) {
            continue;
        }
        let better = match best {
            None => true,
            Some(current) => {
                route.param_count < current.param_count
                    || (route.param_count == current.param_count
                        && route.name.to_lowercase() < current.name.to_lowercase())
            }
        };
        if better {
            best = Some(route);
        }
    }
    best
}

fn segments_match(route: &[Segment], request: &[&str]) -> bool {
    if route.len() != request.len() {
        return false;
    }
    route
        .iter()
        .zip(request)
        .all(|(segment, value)| match segment {
            Segment::Literal(literal) => literal == value,
            Segment::Param => !value.is_empty(),
        })
}

struct Response {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    content_length: usize,
    content_type: Option<&'static str>,
}

async fn write_response(stream: &mut TcpStream, response: &Response) -> std::io::Result<()> {
    let reason = reqwest::StatusCode::from_u16(response.status)
        .ok()
        .and_then(|status| status.canonical_reason())
        .unwrap_or("");
    let mut head = format!("HTTP/1.1 {} {}\r\n", response.status, reason);
    let mut has_content_type = false;
    for (key, value) in &response.headers {
        let lower = key.to_ascii_lowercase();
        if lower == "content-length"
            || lower == "connection"
            || lower == "transfer-encoding"
            || value.contains(['\r', '\n'])
        {
            continue;
        }
        if lower == "content-type" {
            has_content_type = true;
        }
        head.push_str(key);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    }
    if !has_content_type
        && let Some(content_type) = response.content_type
        && !response.body.is_empty()
    {
        head.push_str("Content-Type: ");
        head.push_str(content_type);
        head.push_str("\r\n");
    }
    head.push_str(&format!("Content-Length: {}\r\n", response.content_length));
    head.push_str("Connection: close\r\n\r\n");

    let write = async {
        stream.write_all(head.as_bytes()).await?;
        if !response.body.is_empty() {
            stream.write_all(&response.body).await?;
        }
        stream.flush().await
    };
    match tokio::time::timeout(SOCKET_TIMEOUT, write).await {
        Ok(result) => result,
        Err(_) => Err(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "Mock response timed out",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route(name: &str, method: HttpMethod, path: &str) -> (String, MockRoute) {
        (
            name.to_owned(),
            MockRoute {
                method,
                path: path.to_owned(),
                ..MockRoute::default()
            },
        )
    }

    #[test]
    fn exact_paths_beat_parameter_routes() {
        let routes = compile_routes(vec![
            route("param", HttpMethod::Get, "/users/:id"),
            route("exact", HttpMethod::Get, "/users/me"),
        ])
        .expect("compile");
        let found = find_route(&routes, HttpMethod::Get, "/users/me").expect("match");
        assert_eq!(found.name, "exact");
    }

    #[test]
    fn ties_are_broken_by_name_case_insensitively() {
        let routes = compile_routes(vec![
            route("beta", HttpMethod::Get, "/users/:id"),
            route("Alpha", HttpMethod::Get, "/users/:name"),
        ])
        .expect("compile");
        let found = find_route(&routes, HttpMethod::Get, "/users/1").expect("match");
        assert_eq!(found.name, "Alpha");
    }

    #[test]
    fn disabled_routes_never_match() {
        let (name, mut disabled) = route("off", HttpMethod::Get, "/off");
        disabled.enabled = false;
        let routes = compile_routes(vec![(name, disabled)]).expect("compile");
        assert!(find_route(&routes, HttpMethod::Get, "/off").is_none());
    }

    #[test]
    fn methods_must_match() {
        let routes =
            compile_routes(vec![route("post", HttpMethod::Post, "/users")]).expect("compile");
        assert!(find_route(&routes, HttpMethod::Get, "/users").is_none());
        assert!(find_route(&routes, HttpMethod::Post, "/users").is_some());
    }

    #[test]
    fn percent_encoded_paths_are_decoded() {
        assert_eq!(normalize_request_path("/hello%20world"), "/hello world");
        assert_eq!(normalize_request_path("/users/"), "/users");
        assert_eq!(normalize_request_path("/"), "/");
        assert_eq!(percent_decode("/bad%2"), "/bad%2");
    }
}
