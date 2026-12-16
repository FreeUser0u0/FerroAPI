//! Bounded, cancellable load tests.
//!
//! Runs reuse the same request builder as normal sends so headers, auth,
//! query parameters and templates behave identically.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use parking_lot::Mutex;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::error::{ErrorCode, FerroError, FerroResult};
use crate::http::client::{FileBodyCache, build_request_with_files};
use crate::http::executor::map_reqwest_error;
use crate::models::loadtest::{
    LoadTestEvent, LoadTestInput, LoadTestLatency, LoadTestResult, LoadTestStatusCount,
    MAX_ACTIVE_LOAD_TESTS,
};
use crate::models::request::{MultipartFieldKind, RequestBody, RequestFile};
use crate::state::AppState;
use crate::storage::WorkspaceGuard;
use crate::template::{SecretHandling, resolve_request};

/// Largest total file payload preloaded for a load test, in bytes.
pub const MAX_LOADTEST_FILE_BYTES: u64 = 64 * 1024 * 1024;

/// Active run ids and their cancellation tokens.
#[derive(Default)]
pub struct ActiveRuns {
    runs: Mutex<HashMap<String, Arc<CancellationToken>>>,
}

impl ActiveRuns {
    /// Register a run, rejecting the fifth concurrent run.
    fn register(&self, run_id: &str, token: Arc<CancellationToken>) -> FerroResult<()> {
        let mut runs = self.runs.lock();
        if runs.len() >= MAX_ACTIVE_LOAD_TESTS {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                format!("At most {MAX_ACTIVE_LOAD_TESTS} load tests can run at once"),
            ));
        }
        runs.insert(run_id.to_owned(), token);
        Ok(())
    }

    /// Cancel one run, returning whether it was active.
    pub fn cancel(&self, run_id: &str) -> bool {
        let runs = self.runs.lock();
        match runs.get(run_id) {
            Some(token) => {
                token.cancel();
                true
            }
            None => false,
        }
    }

    fn finish(&self, run_id: &str) {
        self.runs.lock().remove(run_id);
    }
}

struct RunPlan {
    run_id: String,
    request: RequestFile,
    workspace_root: Option<PathBuf>,
    files: Arc<FileBodyCache>,
    client: reqwest::Client,
    requests: u32,
    concurrency: u32,
    timeout_ms: u64,
}

struct Sample {
    status: Option<u16>,
    error: Option<FerroError>,
    latency_ms: f64,
    bytes: u64,
}

/// Start a load test after validating and building the first request.
pub async fn start(
    state: &AppState,
    input: LoadTestInput,
    default_timeout_ms: u64,
    emit: impl Fn(LoadTestEvent) + Send + Sync + 'static,
) -> FerroResult<String> {
    input
        .validate()
        .map_err(|message| FerroError::new(ErrorCode::InvalidInput, message))?;
    if state.load_tests.runs.lock().len() >= MAX_ACTIVE_LOAD_TESTS {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            format!("At most {MAX_ACTIVE_LOAD_TESTS} load tests can run at once"),
        ));
    }
    let follow_redirects = input.follow_redirects.unwrap_or(true);
    let timeout_ms = input.timeout_ms.unwrap_or(default_timeout_ms);
    if timeout_ms == 0 {
        return Err(FerroError::new(
            ErrorCode::InvalidInput,
            "Timeout must be between 1 and 600000 ms",
        ));
    }
    let environment = state.send_environment(input.environment_override.as_deref())?;
    let resolved = resolve_request(&input.request, &environment.values, SecretHandling::Actual);
    if !resolved.missing.is_empty() {
        let mut names = resolved.missing;
        names.sort();
        return Err(
            FerroError::new(ErrorCode::InvalidInput, "Missing environment variables")
                .with_detail(names.join(", ")),
        );
    }
    let files = preload_files(&resolved.request, environment.root.as_deref()).await?;
    let client = if follow_redirects {
        state.clients.following.clone()
    } else {
        state.clients.no_redirect.clone()
    };
    build_request_with_files(
        &client,
        &resolved.request,
        environment.root.as_deref(),
        &files,
    )
    .await?;

    let run_id = uuid::Uuid::now_v7().to_string();
    let token = Arc::new(CancellationToken::new());
    state.load_tests.register(&run_id, Arc::clone(&token))?;

    let plan = RunPlan {
        run_id: run_id.clone(),
        request: resolved.request,
        workspace_root: environment.root,
        files,
        client,
        requests: input.requests,
        concurrency: input.concurrency,
        timeout_ms,
    };
    let active = Arc::clone(&state.load_tests);
    let task_run_id = run_id.clone();
    tauri::async_runtime::spawn(async move {
        let result = execute_run(plan, token, &emit).await;
        emit(LoadTestEvent::Done { result });
        active.finish(&task_run_id);
    });
    Ok(run_id)
}

/// Workspace-relative file paths referenced by the request body.
fn referenced_files(request: &RequestFile) -> Vec<String> {
    match &request.body {
        RequestBody::Binary { file_path } => vec![file_path.clone()],
        RequestBody::Multipart { fields } => fields
            .iter()
            .filter(|field| field.enabled && field.kind == MultipartFieldKind::File)
            .filter_map(|field| field.file_path.clone())
            .collect(),
        _ => Vec::new(),
    }
}

/// Read file bodies once so concurrent workers can clone the shared bytes.
async fn preload_files(
    request: &RequestFile,
    workspace_root: Option<&std::path::Path>,
) -> FerroResult<Arc<FileBodyCache>> {
    let paths = referenced_files(request);
    if paths.is_empty() {
        return Ok(Arc::new(FileBodyCache::new()));
    }
    let Some(root) = workspace_root else {
        return Err(FerroError::new(
            ErrorCode::NoWorkspace,
            "Open a workspace to send file bodies",
        ));
    };
    let guard = WorkspaceGuard::new(root)?;
    let mut cache = FileBodyCache::new();
    let mut total = 0_u64;
    for path in paths {
        if cache.contains_key(&path) {
            continue;
        }
        let resolved = guard.resolve_existing(&path)?;
        let metadata = tokio::fs::metadata(&resolved).await.map_err(|error| {
            FerroError::new(ErrorCode::Io, "Failed to inspect the request body file")
                .with_detail(error.to_string())
                .with_path(path.clone())
        })?;
        if !metadata.is_file() {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "The request body file is not a regular file",
            )
            .with_path(path));
        }
        if metadata.len() > MAX_LOADTEST_FILE_BYTES {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "Load tests can preload at most 64 MiB of file bodies",
            ));
        }
        let bytes = tokio::fs::read(&resolved).await.map_err(|error| {
            FerroError::new(ErrorCode::Io, "Failed to read the request body file")
                .with_detail(error.to_string())
                .with_path(path.clone())
        })?;
        total = total.saturating_add(bytes.len() as u64);
        if total > MAX_LOADTEST_FILE_BYTES {
            return Err(FerroError::new(
                ErrorCode::InvalidInput,
                "Load tests can preload at most 64 MiB of file bodies",
            ));
        }
        cache.insert(path, Bytes::from(bytes));
    }
    Ok(Arc::new(cache))
}

async fn execute_run(
    plan: RunPlan,
    token: Arc<CancellationToken>,
    emit: &impl Fn(LoadTestEvent),
) -> LoadTestResult {
    let started = Instant::now();
    let semaphore = Arc::new(Semaphore::new(plan.concurrency as usize));
    let mut tasks: JoinSet<Sample> = JoinSet::new();
    let mut next_index = 0_u32;
    let mut completed = 0_u32;
    let mut succeeded = 0_u32;
    let mut failed = 0_u32;
    let mut statuses: HashMap<u16, u32> = HashMap::new();
    let mut errors: HashMap<(ErrorCode, String), u32> = HashMap::new();
    let mut latencies: Vec<f64> = Vec::new();
    let mut bytes_received = 0_u64;
    let mut last_progress = Instant::now();

    loop {
        if next_index < plan.requests && !token.is_cancelled() {
            let permit = tokio::select! {
                biased;
                () = token.cancelled() => break,
                permit = Arc::clone(&semaphore).acquire_owned() => permit,
            };
            let Ok(permit) = permit else {
                break;
            };
            if token.is_cancelled() {
                break;
            }
            let request = plan.request.clone();
            let client = plan.client.clone();
            let root = plan.workspace_root.clone();
            let files = Arc::clone(&plan.files);
            let timeout_ms = plan.timeout_ms;
            tasks.spawn(async move {
                let _permit = permit;
                execute_one(&client, &request, root.as_deref(), &files, timeout_ms).await
            });
            next_index += 1;

            while let Some(joined) = tasks.try_join_next() {
                record(
                    joined,
                    &mut completed,
                    &mut succeeded,
                    &mut failed,
                    &mut statuses,
                    &mut errors,
                    &mut latencies,
                    &mut bytes_received,
                );
            }
        } else if tasks.is_empty() {
            break;
        }

        if !tasks.is_empty() {
            let joined = tokio::select! {
                biased;
                joined = tasks.join_next() => joined,
                () = tokio::time::sleep(Duration::from_millis(25)) => None,
            };
            if let Some(joined) = joined {
                record(
                    joined,
                    &mut completed,
                    &mut succeeded,
                    &mut failed,
                    &mut statuses,
                    &mut errors,
                    &mut latencies,
                    &mut bytes_received,
                );
            }
        }

        if last_progress.elapsed() >= Duration::from_millis(100) {
            emit(LoadTestEvent::Progress {
                completed,
                total: plan.requests,
                in_flight: next_index.saturating_sub(completed),
                elapsed_ms: elapsed_ms(started),
            });
            last_progress = Instant::now();
        }
    }

    while let Some(joined) = tasks.join_next().await {
        record(
            joined,
            &mut completed,
            &mut succeeded,
            &mut failed,
            &mut statuses,
            &mut errors,
            &mut latencies,
            &mut bytes_received,
        );
    }

    let cancelled = token.is_cancelled();
    let duration_ms = elapsed_ms(started);
    emit(LoadTestEvent::Progress {
        completed,
        total: plan.requests,
        in_flight: 0,
        elapsed_ms: duration_ms,
    });

    latencies.sort_by(|left, right| left.total_cmp(right));
    let mut status_list: Vec<LoadTestStatusCount> = statuses
        .into_iter()
        .map(|(status, count)| LoadTestStatusCount { status, count })
        .collect();
    status_list.sort_by_key(|entry| entry.status);
    let mut error_list: Vec<crate::models::loadtest::LoadTestErrorCount> = errors
        .into_iter()
        .map(
            |((code, message), count)| crate::models::loadtest::LoadTestErrorCount {
                code,
                message,
                count,
            },
        )
        .collect();
    error_list.sort_by(|left, right| {
        right
            .count
            .cmp(&left.count)
            .then_with(|| left.message.cmp(&right.message))
    });
    let mean = if latencies.is_empty() {
        0.0
    } else {
        latencies.iter().sum::<f64>() / latencies.len() as f64
    };
    let latency = LoadTestLatency {
        min_ms: round_ms(latencies.first().copied().unwrap_or(0.0)),
        p50_ms: round_ms(percentile(&latencies, 50.0)),
        p90_ms: round_ms(percentile(&latencies, 90.0)),
        p95_ms: round_ms(percentile(&latencies, 95.0)),
        p99_ms: round_ms(percentile(&latencies, 99.0)),
        max_ms: round_ms(latencies.last().copied().unwrap_or(0.0)),
        mean_ms: round_ms(mean),
    };
    let requests_per_second = if duration_ms == 0 {
        0.0
    } else {
        f64::from(completed) / duration_ms as f64 * 1000.0
    };

    LoadTestResult {
        run_id: plan.run_id,
        total: plan.requests,
        completed,
        succeeded,
        failed,
        cancelled,
        duration_ms,
        requests_per_second,
        latency,
        statuses: status_list,
        errors: error_list,
        bytes_received,
    }
}

#[allow(clippy::too_many_arguments)]
fn record(
    joined: Result<Sample, tokio::task::JoinError>,
    completed: &mut u32,
    succeeded: &mut u32,
    failed: &mut u32,
    statuses: &mut HashMap<u16, u32>,
    errors: &mut HashMap<(ErrorCode, String), u32>,
    latencies: &mut Vec<f64>,
    bytes_received: &mut u64,
) {
    *completed = completed.saturating_add(1);
    let sample = match joined {
        Ok(sample) => sample,
        Err(_) => Sample {
            status: None,
            error: Some(FerroError::new(
                ErrorCode::Internal,
                "Load test worker failed",
            )),
            latency_ms: 0.0,
            bytes: 0,
        },
    };
    *bytes_received = bytes_received.saturating_add(sample.bytes);
    if let Some(status) = sample.status {
        *succeeded = succeeded.saturating_add(1);
        *statuses.entry(status).or_insert(0) += 1;
    } else if let Some(error) = sample.error {
        *failed = failed.saturating_add(1);
        *errors.entry((error.code, error.message)).or_insert(0) += 1;
    }
    latencies.push(sample.latency_ms);
}

async fn execute_one(
    client: &reqwest::Client,
    request: &RequestFile,
    workspace_root: Option<&std::path::Path>,
    files: &FileBodyCache,
    timeout_ms: u64,
) -> Sample {
    let mut built = match build_request_with_files(client, request, workspace_root, files).await {
        Ok(built) => built,
        Err(error) => {
            return Sample {
                status: None,
                error: Some(error),
                latency_ms: 0.0,
                bytes: 0,
            };
        }
    };
    *built.request.timeout_mut() = Some(Duration::from_millis(timeout_ms));
    let started = Instant::now();
    match client.execute(built.request).await {
        Ok(response) => Sample {
            status: Some(response.status().as_u16()),
            error: None,
            latency_ms: elapsed_f64(started),
            bytes: response.content_length().unwrap_or(0),
        },
        Err(error) => Sample {
            status: None,
            error: Some(map_reqwest_error(error)),
            latency_ms: elapsed_f64(started),
            bytes: 0,
        },
    }
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn elapsed_f64(started: Instant) -> f64 {
    started.elapsed().as_secs_f64() * 1000.0
}

fn round_ms(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn percentile(sorted: &[f64], percent: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let rank = ((percent / 100.0) * sorted.len() as f64).ceil() as usize;
    let index = rank.saturating_sub(1).min(sorted.len() - 1);
    sorted[index]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nearest_rank_percentiles_use_the_sorted_sample() {
        let sample: Vec<f64> = (1..=10).map(f64::from).collect();
        assert_eq!(percentile(&sample, 50.0), 5.0);
        assert_eq!(percentile(&sample, 90.0), 9.0);
        assert_eq!(percentile(&sample, 99.0), 10.0);
        assert_eq!(percentile(&[], 50.0), 0.0);
    }

    #[test]
    fn latencies_round_to_one_decimal() {
        assert_eq!(round_ms(12.345), 12.3);
        assert_eq!(round_ms(12.35), 12.4);
    }

    #[test]
    fn referenced_files_skip_disabled_parts() {
        let request = RequestFile {
            body: RequestBody::Multipart {
                fields: vec![
                    crate::models::request::MultipartField {
                        key: "file".to_owned(),
                        value: String::new(),
                        enabled: true,
                        kind: MultipartFieldKind::File,
                        file_path: Some("data/a.bin".to_owned()),
                    },
                    crate::models::request::MultipartField {
                        key: "skipped".to_owned(),
                        value: String::new(),
                        enabled: false,
                        kind: MultipartFieldKind::File,
                        file_path: Some("data/b.bin".to_owned()),
                    },
                ],
            },
            ..RequestFile::default()
        };
        assert_eq!(referenced_files(&request), vec!["data/a.bin"]);
    }

    #[tokio::test]
    async fn secret_values_are_used_but_never_appear_in_events() {
        use std::sync::Mutex as StdMutex;

        use wiremock::matchers::{header, method};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        const SECRET: &str = "s3cret-token-value";
        let folder = tempfile::tempdir().expect("tempdir");
        let (workspace, _info) =
            crate::storage::Workspace::open(folder.path(), |_| {}).expect("workspace");
        let environments = folder.path().join(".ferroapi").join("environments");
        std::fs::create_dir_all(&environments).expect("environments dir");
        std::fs::write(environments.join("qa.json"), r#"{"version":1,"values":[]}"#)
            .expect("public environment");
        std::fs::write(
            environments.join("qa.secrets.json"),
            format!(
                r#"{{"version":1,"values":[{{"key":"token","value":"{SECRET}","enabled":true}}]}}"#
            ),
        )
        .expect("secret environment");

        let upstream = MockServer::start().await;
        Mock::given(method("GET"))
            .and(header("x-api-key", SECRET))
            .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
            .mount(&upstream)
            .await;

        let state = AppState::new();
        state.workspace.lock().replace(workspace);
        let input = LoadTestInput {
            request: RequestFile {
                url: upstream.uri(),
                headers: vec![crate::models::request::KeyValuePair {
                    key: "x-api-key".to_owned(),
                    value: "{{token}}".to_owned(),
                    enabled: true,
                }],
                ..RequestFile::default()
            },
            environment_override: Some("qa".to_owned()),
            requests: 3,
            concurrency: 1,
            timeout_ms: Some(5_000),
            follow_redirects: None,
        };
        let events: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        let run_id = start(&state, input, 30_000, move |event| {
            sink.lock()
                .expect("events lock")
                .push(serde_json::to_string(&event).expect("event json"));
        })
        .await
        .expect("start");
        assert!(!run_id.is_empty());

        let result = loop {
            let done = events.lock().expect("events lock").iter().find_map(|json| {
                match serde_json::from_str::<LoadTestEvent>(json) {
                    Ok(LoadTestEvent::Done { result }) => Some(result),
                    _ => None,
                }
            });
            if let Some(result) = done {
                break result;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        assert_eq!(result.succeeded, 3);
        assert_eq!(result.failed, 0);
        assert_eq!(result.statuses.len(), 1);
        assert_eq!(result.statuses[0].status, 200);
        for json in events.lock().expect("events lock").iter() {
            assert!(!json.contains(SECRET), "event leaked the secret: {json}");
        }
    }
}
