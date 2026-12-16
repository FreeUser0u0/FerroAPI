use std::time::Duration;

use ferro_api_lib::loadtest;
use ferro_api_lib::mock::MockServer;
use ferro_api_lib::models::loadtest::{LoadTestEvent, LoadTestInput, LoadTestResult};
use ferro_api_lib::models::mock::MockRoute;
use ferro_api_lib::models::request::{HttpMethod, KeyValuePair, RequestFile};
use ferro_api_lib::state::AppState;
use ferro_api_lib::storage::Workspace;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer as Upstream, ResponseTemplate};

fn route(method: HttpMethod, path: &str) -> MockRoute {
    MockRoute {
        method,
        path: path.to_owned(),
        ..MockRoute::default()
    }
}

#[tokio::test]
async fn mock_server_serves_routes_logs_and_reports_status() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let address = listener.local_addr().expect("address");
    let mut mock = route(HttpMethod::Get, "/users/:id");
    mock.status = 201;
    mock.body = "{\"ok\":true}".to_owned();
    mock.headers = vec![KeyValuePair {
        key: "X-Test".to_owned(),
        value: "yes".to_owned(),
        enabled: true,
    }];

    let mut server = MockServer::default();
    server
        .start_with_listener("127.0.0.1", listener, vec![("users".to_owned(), mock)])
        .expect("start");
    assert!(server.is_running());
    let status = server.status();
    assert_eq!(status.route_count, 1);
    assert_eq!(status.port, Some(address.port()));

    let client = reqwest::Client::new();
    let response = client
        .get(format!("http://{address}/users/7"))
        .send()
        .await
        .expect("send");
    assert_eq!(response.status().as_u16(), 201);
    assert_eq!(response.headers()["x-test"], "yes");
    assert_eq!(response.text().await.expect("body"), "{\"ok\":true}");

    let missing = client
        .get(format!("http://{address}/missing"))
        .send()
        .await
        .expect("send");
    assert_eq!(missing.status().as_u16(), 404);
    let body = missing.text().await.expect("body");
    assert!(body.contains("No mock route matches GET /missing"));

    tokio::time::sleep(Duration::from_millis(100)).await;
    let log = server.log();
    assert_eq!(log.len(), 2);
    assert_eq!(log[0].path, "/missing");
    assert_eq!(log[0].status, 404);
    assert_eq!(log[0].route, None);
    assert_eq!(log[1].path, "/users/7");
    assert_eq!(log[1].route.as_deref(), Some("users"));
    assert_eq!(server.status().request_count, 2);

    server.clear_log();
    assert!(server.log().is_empty());
    assert_eq!(server.status().request_count, 0);

    let running = server.take_running().expect("running");
    running.stop().await;
    assert!(!server.is_running());
}

#[tokio::test]
async fn disabled_routes_and_wrong_methods_return_404() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let address = listener.local_addr().expect("address");
    let mut disabled = route(HttpMethod::Get, "/off");
    disabled.enabled = false;
    let mut server = MockServer::default();
    server
        .start_with_listener(
            "127.0.0.1",
            listener,
            vec![
                ("off".to_owned(), disabled),
                ("post".to_owned(), route(HttpMethod::Post, "/users")),
            ],
        )
        .expect("start");

    let client = reqwest::Client::new();
    for path in ["/off", "/users"] {
        let response = client
            .get(format!("http://{address}{path}"))
            .send()
            .await
            .expect("send");
        assert_eq!(response.status().as_u16(), 404, "path: {path}");
    }
    let response = client
        .post(format!("http://{address}/users"))
        .send()
        .await
        .expect("send");
    assert_eq!(response.status().as_u16(), 200);
    server.take_running().expect("running").stop().await;
}

#[tokio::test]
async fn load_test_reports_progress_and_results() {
    let upstream = Upstream::start().await;
    Mock::given(method("GET"))
        .and(path("/slow"))
        .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
        .mount(&upstream)
        .await;

    let state = AppState::new();
    let input = LoadTestInput {
        request: RequestFile {
            url: format!("{}/slow", upstream.uri()),
            ..RequestFile::default()
        },
        environment_override: None,
        requests: 6,
        concurrency: 2,
        timeout_ms: Some(5_000),
        follow_redirects: None,
    };
    let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
    let run_id = loadtest::start(&state, input, 30_000, move |event| {
        let _ = sender.send(event);
    })
    .await
    .expect("start");
    assert!(!run_id.is_empty());

    let mut progress_events = 0;
    let result = loop {
        let event = tokio::time::timeout(Duration::from_secs(10), receiver.recv())
            .await
            .expect("event timeout")
            .expect("event");
        match event {
            LoadTestEvent::Progress { .. } => progress_events += 1,
            LoadTestEvent::Done { result } => break result,
        }
    };
    assert!(progress_events > 0);
    assert_eq!(result.run_id, run_id);
    assert_eq!(result.total, 6);
    assert_eq!(result.completed, 6);
    assert_eq!(result.succeeded, 6);
    assert_eq!(result.failed, 0);
    assert!(!result.cancelled);
    assert_eq!(result.statuses.len(), 1);
    assert_eq!(result.statuses[0].status, 200);
    assert_eq!(result.statuses[0].count, 6);
    assert!(result.latency.p50_ms >= 0.0);
}

#[tokio::test]
async fn load_test_cancel_stops_new_requests() {
    let upstream = Upstream::start().await;
    Mock::given(method("GET"))
        .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_millis(200)))
        .mount(&upstream)
        .await;

    let state = AppState::new();
    let input = LoadTestInput {
        request: RequestFile {
            url: upstream.uri(),
            ..RequestFile::default()
        },
        environment_override: None,
        requests: 50,
        concurrency: 2,
        timeout_ms: Some(5_000),
        follow_redirects: None,
    };
    let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
    let run_id = loadtest::start(&state, input, 30_000, move |event| {
        let _ = sender.send(event);
    })
    .await
    .expect("start");
    assert!(state.cancel_load_test(&run_id));
    assert!(!state.cancel_load_test("missing"));

    let result: LoadTestResult = loop {
        let event = tokio::time::timeout(Duration::from_secs(10), receiver.recv())
            .await
            .expect("event timeout")
            .expect("event");
        if let LoadTestEvent::Done { result } = event {
            break result;
        }
    };
    assert!(result.cancelled);
    assert!(
        result.completed < result.total,
        "completed: {}",
        result.completed
    );
    assert_eq!(result.completed, result.succeeded + result.failed);
}

#[tokio::test]
async fn load_test_requires_a_workspace_for_file_bodies() {
    let state = AppState::new();
    let input = LoadTestInput {
        request: RequestFile {
            url: "http://127.0.0.1:9/".to_owned(),
            body: ferro_api_lib::models::request::RequestBody::Binary {
                file_path: "payload.bin".to_owned(),
            },
            ..RequestFile::default()
        },
        environment_override: None,
        requests: 1,
        concurrency: 1,
        timeout_ms: None,
        follow_redirects: None,
    };
    let error = loadtest::start(&state, input, 30_000, |_| {})
        .await
        .expect_err("binary body without a workspace");
    assert_eq!(error.code, ferro_api_lib::error::ErrorCode::NoWorkspace);
}

#[tokio::test]
async fn reload_swaps_routes_and_keeps_the_old_set_on_error() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let address = listener.local_addr().expect("address");
    let mut first = route(HttpMethod::Get, "/first");
    first.body = "one".to_owned();
    let mut server = MockServer::default();
    server
        .start_with_listener("127.0.0.1", listener, vec![("first".to_owned(), first)])
        .expect("start");

    let client = reqwest::Client::new();
    let ok = client
        .get(format!("http://{address}/first"))
        .send()
        .await
        .expect("send");
    assert_eq!(ok.text().await.expect("body"), "one");

    let mut second = route(HttpMethod::Post, "/second");
    second.body = "two".to_owned();
    let status = server
        .reload(vec![("second".to_owned(), second)])
        .expect("reload");
    assert_eq!(status.route_count, 1);

    let old = client
        .get(format!("http://{address}/first"))
        .send()
        .await
        .expect("send");
    assert_eq!(old.status().as_u16(), 404);
    let new = client
        .post(format!("http://{address}/second"))
        .send()
        .await
        .expect("send");
    assert_eq!(new.text().await.expect("body"), "two");

    let invalid = MockRoute {
        path: "missing-leading-slash".to_owned(),
        ..MockRoute::default()
    };
    let error = server
        .reload(vec![("invalid".to_owned(), invalid)])
        .expect_err("invalid route");
    assert_eq!(error.code, ferro_api_lib::error::ErrorCode::InvalidInput);
    let new = client
        .post(format!("http://{address}/second"))
        .send()
        .await
        .expect("send");
    assert_eq!(new.text().await.expect("body"), "two");

    server.take_running().expect("running").stop().await;
}

#[test]
fn mock_store_round_trips_creates_conflicts_and_deletes() {
    let folder = tempfile::tempdir().expect("tempdir");
    let (workspace, _info) = Workspace::open(folder.path(), |_| {}).expect("open workspace");
    let store = workspace.mock_store().expect("mock store");

    let created = store.create("health").expect("create");
    assert_eq!(created.name, "health");
    assert_eq!(created.mock.path, "/");
    assert_eq!(store.list().expect("list").len(), 1);

    let mut changed = created.mock.clone();
    changed.status = 204;
    changed.path = "/health".to_owned();
    let saved = store
        .save("health", &changed, &created.hash, false)
        .expect("save");
    assert_ne!(saved.hash, created.hash);

    let conflict = store
        .save("health", &changed, &created.hash, false)
        .expect_err("conflict");
    assert_eq!(conflict.code, ferro_api_lib::error::ErrorCode::Conflict);
    store
        .save("health", &changed, &created.hash, true)
        .expect("forced save");

    store.delete("health").expect("delete");
    assert!(store.list().expect("list").is_empty());
    assert!(!store.directory().join("health.ferro-mock.json").exists());
}

#[tokio::test]
async fn load_test_rejects_a_fifth_active_run() {
    let upstream = Upstream::start().await;
    Mock::given(method("GET"))
        .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_millis(400)))
        .mount(&upstream)
        .await;

    let state = AppState::new();
    let mut run_ids = Vec::new();
    let mut receivers = Vec::new();
    for _ in 0..4 {
        let input = LoadTestInput {
            request: RequestFile {
                url: upstream.uri(),
                ..RequestFile::default()
            },
            environment_override: None,
            requests: 20,
            concurrency: 1,
            timeout_ms: Some(5_000),
            follow_redirects: None,
        };
        let (sender, receiver) = tokio::sync::mpsc::unbounded_channel();
        let run_id = loadtest::start(&state, input, 30_000, move |event| {
            let _ = sender.send(event);
        })
        .await
        .expect("start");
        run_ids.push(run_id);
        receivers.push(receiver);
    }

    let fifth = LoadTestInput {
        request: RequestFile {
            url: upstream.uri(),
            ..RequestFile::default()
        },
        environment_override: None,
        requests: 1,
        concurrency: 1,
        timeout_ms: None,
        follow_redirects: None,
    };
    let error = loadtest::start(&state, fifth, 30_000, |_| {})
        .await
        .expect_err("fifth run");
    assert_eq!(error.code, ferro_api_lib::error::ErrorCode::InvalidInput);
    assert!(error.message.contains("4 load tests"));

    for run_id in &run_ids {
        assert!(state.cancel_load_test(run_id));
    }
    for mut receiver in receivers {
        loop {
            let event = tokio::time::timeout(Duration::from_secs(10), receiver.recv())
                .await
                .expect("event timeout")
                .expect("event");
            if let LoadTestEvent::Done { result } = event {
                assert!(result.cancelled);
                break;
            }
        }
    }
}
