//! Real-world corpus verification.
//!
//! This test is ignored by default so a normal `cargo test` never needs the
//! Desktop corpus. `scripts/realworld/run-imports.mjs` and
//! `scripts/realworld/run-http.mjs` build a runtime manifest with absolute
//! paths and invoke it with `-- --ignored`.
//!
//! The test only reads corpus files as data; it never executes downloaded
//! repository code. Workspaces live in temp folders under
//! `FERRO_REALWORLD_RUN_ROOT` (when provided), and sentinel files are hashed
//! before and after import applies.

use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use ferro_api_lib::error::ErrorCode;
use ferro_api_lib::headless::{VariableOverride, WorkspaceContext};
use ferro_api_lib::import::{MAX_IMPORT_BYTES, apply::apply, parse_file};
use ferro_api_lib::models::import::{
    ImportApplyInput, ImportConflictPolicy, ImportFormat, ImportPlan,
};
use ferro_api_lib::models::request::{RequestBody, RequestFile};
use ferro_api_lib::storage::Workspace;
use serde_json::{Value, json};

#[test]
#[ignore = "requires FERRO_REALWORLD_RUNTIME_MANIFEST from scripts/realworld/run-imports.mjs"]
fn realworld_corpus_pipeline() {
    let runtime_manifest_path = PathBuf::from(
        std::env::var_os("FERRO_REALWORLD_RUNTIME_MANIFEST").expect(
            "Set FERRO_REALWORLD_RUNTIME_MANIFEST to the runtime manifest written by scripts/realworld/run-imports.mjs",
        ),
    );
    let results_path = PathBuf::from(
        std::env::var_os("FERRO_REALWORLD_RESULTS")
            .expect("Set FERRO_REALWORLD_RESULTS to the JSON file the test should write"),
    );
    let run_root = std::env::var_os("FERRO_REALWORLD_RUN_ROOT").map(PathBuf::from);
    if let Some(root) = &run_root {
        fs::create_dir_all(root).expect("create temp run root");
    }

    let manifest_bytes = fs::read(&runtime_manifest_path).unwrap_or_else(|error| {
        panic!(
            "Could not read runtime manifest {}: {error}",
            runtime_manifest_path.display()
        )
    });
    let manifest: Value = serde_json::from_slice(&manifest_bytes).expect("runtime manifest JSON");
    assert_eq!(u64_field(&manifest, "schemaVersion"), 1);
    let corpus_root = PathBuf::from(str_field(&manifest, "corpusRoot"));
    assert!(
        corpus_root.is_dir(),
        "Corpus root is missing: {}",
        corpus_root.display()
    );
    let minimums = &manifest["minimums"];

    let started = Instant::now();
    let mut failures: Vec<Value> = Vec::new();

    // 1. Verify pinned commits, licenses, sizes and SHA-256 of every corpus file.
    let repositories = manifest["repositories"]
        .as_array()
        .expect("repositories array");
    assert!(
        repositories.len() >= u64_field(minimums, "repositories") as usize,
        "Expected at least {} repositories, found {}",
        u64_field(minimums, "repositories"),
        repositories.len()
    );
    let mut verified_files = 0usize;
    let mut verified_bytes = 0u64;
    let mut repo_summaries = Vec::new();
    let mut repo_slugs = HashSet::new();
    let verify_started = Instant::now();
    for repo in repositories {
        let slug = str_field(repo, "slug");
        assert!(
            repo_slugs.insert(slug.to_owned()),
            "duplicate repo slug {slug}"
        );
        let repo_name = str_field(repo, "repo");
        let commit = str_field(repo, "commit");
        assert_eq!(
            commit.len(),
            40,
            "commit must be a 40-char SHA for {repo_name}"
        );
        assert!(
            commit
                .chars()
                .all(|character| character.is_ascii_hexdigit()),
            "commit must be hex for {repo_name}"
        );
        let license = str_field(repo, "license");
        assert!(
            !license.trim().is_empty(),
            "license must be recorded for {repo_name}"
        );
        let license_file = str_field(repo, "licenseFile");
        let files = repo["files"].as_array().expect("repo files array");
        let mut license_checked = false;
        for file in files {
            let relative = str_field(file, "path");
            let absolute = PathBuf::from(str_field(file, "absolutePath"));
            assert!(
                absolute.starts_with(&corpus_root),
                "corpus file escaped corpus root: {}",
                absolute.display()
            );
            let expected_size = u64_field(file, "size");
            let expected_sha = str_field(file, "sha256");
            let bytes = fs::read(&absolute)
                .unwrap_or_else(|error| panic!("read corpus file {}: {error}", absolute.display()));
            assert_eq!(
                bytes.len() as u64,
                expected_size,
                "size mismatch for {slug}/{relative}"
            );
            assert_eq!(
                sha256_hex(&bytes),
                expected_sha,
                "SHA-256 mismatch for {slug}/{relative}"
            );
            verified_files += 1;
            verified_bytes += expected_size;
            if relative == license_file {
                license_checked = true;
                assert!(!license.trim().is_empty());
            }
        }
        assert!(
            license_checked,
            "license file {license_file} missing for {repo_name}"
        );
        repo_summaries.push(json!({
            "slug": slug,
            "repo": repo_name,
            "ref": str_field(repo, "ref"),
            "commit": commit,
            "license": license,
            "licenseFile": license_file,
            "fileCount": files.len(),
        }));
    }
    let verify_ms = elapsed_ms(verify_started);

    // 2. Parse every importable artifact and collect per-artifact timings.
    let artifacts = manifest["artifacts"].as_array().expect("artifacts array");
    assert!(
        artifacts.len() >= u64_field(minimums, "importableArtifacts") as usize,
        "Expected at least {} artifacts, found {}",
        u64_field(minimums, "importableArtifacts"),
        artifacts.len()
    );
    let mut parsed_plans: Vec<(String, ImportPlanSummary)> = Vec::new();
    let mut artifact_results = Vec::new();
    let mut parsed_formats: BTreeSet<String> = BTreeSet::new();
    let mut total_planned_requests = 0usize;
    let mut total_warnings = 0usize;
    let parse_started = Instant::now();
    for artifact in artifacts {
        let id = str_field(artifact, "id");
        let repo = str_field(artifact, "repo");
        let relative = str_field(artifact, "path");
        let expected_format = str_field(artifact, "expectedImportFormat");
        let absolute = PathBuf::from(str_field(artifact, "absolutePath"));
        let directory = artifact["directory"].as_bool().unwrap_or(false);
        assert_eq!(
            directory,
            absolute.is_dir(),
            "artifact directory flag mismatch for {id}"
        );
        if !directory {
            assert!(absolute.is_file(), "artifact file missing for {id}");
        }
        let parse_start = Instant::now();
        let outcome = parse_file(&absolute);
        let parse_ms = elapsed_ms(parse_start);
        match outcome {
            Ok(plan) => {
                let actual_format = expected_format_name(plan.format);
                let format_ok = actual_format == expected_format;
                if !format_ok {
                    failures.push(json!({
                        "kind": "artifact-format-mismatch",
                        "artifactId": id,
                        "expected": expected_format,
                        "actual": actual_format,
                    }));
                }
                parsed_formats.insert(actual_format.to_owned());
                let request_count = plan.requests.len();
                let folder_count = plan.folders.len();
                let environment_count = plan.environments.len();
                total_planned_requests += request_count;
                total_warnings += plan.warnings.len();
                let warnings: Vec<Value> = plan
                    .warnings
                    .iter()
                    .map(|warning| json!({"path": warning.path, "message": warning.message}))
                    .collect();
                let environments: Vec<Value> = plan
                    .environments
                    .iter()
                    .map(|environment| {
                        json!({
                            "name": environment.name,
                            "valueCount": environment.values.len(),
                            "secretCount": environment.secrets.len(),
                            "keys": environment.values.iter().map(|value| value.key.clone()).collect::<Vec<_>>(),
                        })
                    })
                    .collect();
                artifact_results.push(json!({
                    "id": id,
                    "repo": repo,
                    "path": relative,
                    "ok": true,
                    "directory": directory,
                    "expectedFormat": expected_format,
                    "format": actual_format,
                    "sourceName": plan.source_name,
                    "requests": request_count,
                    "folders": folder_count,
                    "environments": environment_count,
                    "environmentDetails": environments,
                    "warnings": warnings,
                    "parseMs": parse_ms,
                }));
                parsed_plans.push((
                    id.to_owned(),
                    ImportPlanSummary {
                        actual_format: actual_format.to_owned(),
                        plan,
                    },
                ));
            }
            Err(error) => {
                let failure = json!({
                    "kind": "artifact-parse-failure",
                    "artifactId": id,
                    "repo": repo,
                    "path": relative,
                    "code": error.code,
                    "message": error.message,
                    "detail": error.detail,
                });
                failures.push(failure.clone());
                artifact_results.push(json!({
                    "id": id,
                    "repo": repo,
                    "path": relative,
                    "ok": false,
                    "directory": directory,
                    "expectedFormat": expected_format,
                    "error": {
                        "code": error.code,
                        "message": error.message,
                        "detail": error.detail,
                    },
                    "parseMs": parse_ms,
                }));
            }
        }
    }
    let parse_total_ms = elapsed_ms(parse_started);
    assert!(
        parsed_plans.len() >= u64_field(minimums, "importableArtifacts") as usize,
        "Only {} of {} artifacts parsed",
        parsed_plans.len(),
        artifacts.len()
    );
    assert!(
        (total_planned_requests as u64) >= u64_field(minimums, "plannedRequests"),
        "Only {total_planned_requests} requests parsed across plans"
    );
    assert!(
        parsed_formats.len() >= u64_field(minimums, "importFormats") as usize,
        "Only {} distinct formats parsed: {parsed_formats:?}",
        parsed_formats.len()
    );
    for required in ["OpenApi", "Swagger", "Postman", "Insomnia", "Bruno"] {
        assert!(
            parsed_formats.contains(required),
            "Missing required import format {required}; parsed formats: {parsed_formats:?}"
        );
    }

    // 3. Parse environment fixtures (Postman environments and Bruno .bru environments).
    let environment_files = manifest["environmentFiles"]
        .as_array()
        .expect("environmentFiles array");
    assert!(
        environment_files.len() >= u64_field(minimums, "environmentFiles") as usize,
        "Expected at least {} environment files, found {}",
        u64_field(minimums, "environmentFiles"),
        environment_files.len()
    );
    let mut environment_results = Vec::new();
    let mut environment_plans: Vec<(String, ImportPlanSummary)> = Vec::new();
    let mut environment_parse_ok = 0usize;
    for entry in environment_files {
        let id = str_field(entry, "id");
        let repo = str_field(entry, "repo");
        let relative = str_field(entry, "path");
        let absolute = PathBuf::from(str_field(entry, "absolutePath"));
        let expected_format = str_field(entry, "expectedImportFormat");
        let expect_parse = entry["expectParse"].as_bool().unwrap_or(true);
        let parse_start = Instant::now();
        let outcome = parse_file(&absolute);
        let parse_ms = elapsed_ms(parse_start);
        match outcome {
            Ok(plan) => {
                let actual_format = expected_format_name(plan.format);
                let format_matches = actual_format == expected_format;
                let parsed_env_count = plan.environments.len();
                let environment_values = plan
                    .environments
                    .iter()
                    .map(|environment| {
                        json!({
                            "name": environment.name,
                            "valueCount": environment.values.len(),
                            "secretCount": environment.secrets.len(),
                            "keys": environment.values.iter().chain(environment.secrets.iter()).map(|value| value.key.clone()).collect::<Vec<_>>(),
                        })
                    })
                    .collect::<Vec<_>>();
                if !expect_parse {
                    failures.push(json!({
                        "kind": "environment-unexpectedly-parsed",
                        "environmentId": id,
                        "path": relative,
                    }));
                } else if !format_matches {
                    failures.push(json!({
                        "kind": "environment-format-mismatch",
                        "environmentId": id,
                        "expected": expected_format,
                        "actual": actual_format,
                    }));
                }
                if expect_parse {
                    environment_parse_ok += 1;
                    environment_plans.push((
                        id.to_owned(),
                        ImportPlanSummary {
                            actual_format: actual_format.to_owned(),
                            plan,
                        },
                    ));
                }
                environment_results.push(json!({
                    "id": id,
                    "repo": repo,
                    "path": relative,
                    "ok": expect_parse && format_matches,
                    "expectedParse": expect_parse,
                    "expectedFormat": expected_format,
                    "format": actual_format,
                    "environments": parsed_env_count,
                    "environmentDetails": environment_values,
                    "parseMs": parse_ms,
                }));
            }
            Err(error) => {
                if expect_parse {
                    let failure = json!({
                        "kind": "environment-parse-failure",
                        "environmentId": id,
                        "repo": repo,
                        "path": relative,
                        "code": error.code,
                        "message": error.message,
                        "detail": error.detail,
                    });
                    failures.push(failure);
                }
                environment_results.push(json!({
                    "id": id,
                    "repo": repo,
                    "path": relative,
                    "ok": !expect_parse,
                    "expectedParse": expect_parse,
                    "expectedFormat": expected_format,
                    "rejectedAsExpected": !expect_parse,
                    "error": {
                        "code": error.code,
                        "message": error.message,
                        "detail": error.detail,
                    },
                    "parseMs": parse_ms,
                }));
            }
        }
    }
    assert!(
        (environment_parse_ok as u64) >= u64_field(minimums, "environmentFilesParseable"),
        "Only {environment_parse_ok} environment files parsed"
    );

    // 4. Validate generated GraphQL payloads and schema material.
    let graphql_payloads = manifest["graphqlPayloads"]
        .as_array()
        .expect("graphqlPayloads array");
    assert!(
        graphql_payloads.len() >= u64_field(minimums, "graphqlPayloads") as usize,
        "Expected at least {} GraphQL payloads, found {}",
        u64_field(minimums, "graphqlPayloads"),
        graphql_payloads.len()
    );
    let mut graphql_results = Vec::new();
    for payload in graphql_payloads {
        let id = str_field(payload, "id");
        let absolute = PathBuf::from(str_field(payload, "absolutePath"));
        let bytes = fs::read(&absolute)
            .unwrap_or_else(|error| panic!("read GraphQL payload {}: {error}", absolute.display()));
        assert_eq!(bytes.len() as u64, u64_field(payload, "size"));
        assert_eq!(sha256_hex(&bytes), str_field(payload, "sha256"));
        let request: RequestFile = serde_json::from_slice(&bytes)
            .unwrap_or_else(|error| panic!("GraphQL payload {id} is not a RequestFile: {error}"));
        let RequestBody::Graphql {
            query,
            variables,
            operation_name,
        } = &request.body
        else {
            panic!("GraphQL payload {id} does not use a graphql body");
        };
        assert!(
            !query.trim().is_empty(),
            "GraphQL payload {id} has an empty query"
        );
        let parsed_variables: Value = if variables.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(variables)
                .unwrap_or_else(|error| panic!("GraphQL payload {id} variables: {error}"))
        };
        assert_eq!(parsed_variables, payload["variables"]);
        let expected_operation = payload["operationName"].as_str().unwrap_or("");
        assert_eq!(operation_name, expected_operation);
        let schema_path = PathBuf::from(str_field(payload, "schemaAbsolutePath"));
        assert!(
            schema_path.is_file(),
            "GraphQL schema file missing for {id}"
        );
        graphql_results.push(json!({
            "id": id,
            "file": str_field(payload, "file"),
            "schemaRepo": str_field(payload, "schemaRepo"),
            "schemaPath": str_field(payload, "schemaPath"),
            "operationName": operation_name,
            "variables": parsed_variables,
            "auth": request.auth,
            "queryLength": query.len(),
            "ok": true,
        }));
    }

    let graphql_schemas = manifest["graphqlSchemas"]
        .as_array()
        .expect("graphqlSchemas array");
    let mut schema_summaries = Vec::new();
    for schema in graphql_schemas {
        let absolute = PathBuf::from(str_field(schema, "absolutePath"));
        let bytes = fs::read(&absolute)
            .unwrap_or_else(|error| panic!("read schema {}: {error}", absolute.display()));
        assert_eq!(bytes.len() as u64, u64_field(schema, "size"));
        assert_eq!(sha256_hex(&bytes), str_field(schema, "sha256"));
        schema_summaries.push(json!({
            "id": str_field(schema, "id"),
            "repo": str_field(schema, "repo"),
            "path": str_field(schema, "path"),
            "size": bytes.len(),
        }));
    }

    // 5. Apply parsed plans into a temp workspace with SHA-256 sentinels.
    let apply_enabled = std::env::var("FERRO_REALWORLD_APPLY")
        .map(|value| value != "0")
        .unwrap_or(true);
    let mut apply_report = json!({"enabled": apply_enabled});
    let mut applied_environment_count = 0usize;
    if apply_enabled {
        let sandbox = match &run_root {
            Some(root) => tempfile::Builder::new()
                .prefix("apply-workspace-")
                .tempdir_in(root)
                .expect("create apply workspace temp dir"),
            None => tempfile::tempdir().expect("create apply workspace temp dir"),
        };
        let root = sandbox.path();
        let (workspace, _info) = Workspace::open(root, |_| {}).expect("open temp workspace");
        let sentinel_files = [
            (
                "sentinel-corpus.txt",
                "ferroapi realworld corpus sentinel v1\n",
            ),
            (
                "existing/sentinel-user-file.txt",
                "user file must remain untouched\n",
            ),
        ];
        for (relative, contents) in sentinel_files {
            let path = root.join(relative);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).expect("create sentinel folder");
            }
            fs::write(&path, contents).expect("write sentinel file");
        }
        let sentinel_before: Vec<(String, String)> = sentinel_files
            .iter()
            .map(|(relative, _)| {
                let bytes = fs::read(root.join(relative)).expect("read sentinel before apply");
                ((*relative).to_owned(), sha256_hex(&bytes))
            })
            .collect();

        let apply_started = Instant::now();
        let mut plan_applies = Vec::new();
        let mut apply_errors = Vec::new();
        let mut total_created = 0u32;
        let mut total_overwritten = 0u32;
        let mut total_skipped = 0u32;
        for (id, summary) in &parsed_plans {
            let destination = format!("imports/{id}");
            fs::create_dir_all(root.join("imports").join(id)).expect("create import destination");
            let input = ImportApplyInput {
                import_id: format!("realworld-corpus-{id}"),
                destination: destination.clone(),
                policy: ImportConflictPolicy::Skip,
                include_environments: true,
            };
            let apply_start = Instant::now();
            let outcome = apply(&workspace, &summary.plan, &input);
            let apply_ms = elapsed_ms(apply_start);
            match outcome {
                Ok(result) => {
                    total_created += result.created;
                    total_overwritten += result.overwritten;
                    total_skipped += result.skipped;
                    for error in &result.errors {
                        apply_errors.push(json!({
                            "artifactId": id,
                            "path": error.path,
                            "message": error.message,
                        }));
                    }
                    plan_applies.push(json!({
                        "id": id,
                        "format": summary.actual_format,
                        "ok": true,
                        "created": result.created,
                        "overwritten": result.overwritten,
                        "skipped": result.skipped,
                        "environments": result.environments,
                        "errors": result.errors.iter().map(|error| json!({"path": error.path, "message": error.message})).collect::<Vec<_>>(),
                        "firstRequest": result.first_request,
                        "applyMs": apply_ms,
                    }));
                }
                Err(error) => {
                    let failure = json!({
                        "kind": "plan-apply-failure",
                        "artifactId": id,
                        "code": error.code,
                        "message": error.message,
                        "detail": error.detail,
                    });
                    failures.push(failure.clone());
                    plan_applies.push(json!({
                        "id": id,
                        "format": summary.actual_format,
                        "ok": false,
                        "error": {
                            "code": error.code,
                            "message": error.message,
                            "detail": error.detail,
                        },
                        "applyMs": apply_ms,
                    }));
                }
            }
        }

        let mut env_applies = Vec::new();
        for (id, summary) in &environment_plans {
            let input = ImportApplyInput {
                import_id: format!("realworld-env-{id}"),
                destination: String::new(),
                policy: ImportConflictPolicy::Rename,
                include_environments: true,
            };
            let apply_start = Instant::now();
            let outcome = apply(&workspace, &summary.plan, &input);
            let apply_ms = elapsed_ms(apply_start);
            match outcome {
                Ok(result) => {
                    applied_environment_count += result.environments.len();
                    let errors: Vec<Value> = result
                        .errors
                        .iter()
                        .map(|error| json!({"path": error.path, "message": error.message}))
                        .collect();
                    env_applies.push(json!({
                        "id": id,
                        "ok": true,
                        "created": result.created,
                        "skipped": result.skipped,
                        "environments": result.environments,
                        "errors": errors,
                        "applyMs": apply_ms,
                    }));
                }
                Err(error) => {
                    failures.push(json!({
                        "kind": "environment-apply-failure",
                        "environmentId": id,
                        "code": error.code,
                        "message": error.message,
                        "detail": error.detail,
                    }));
                    env_applies.push(json!({
                        "id": id,
                        "ok": false,
                        "error": {
                            "code": error.code,
                            "message": error.message,
                            "detail": error.detail,
                        },
                        "applyMs": apply_ms,
                    }));
                }
            }
        }
        let apply_total_ms = elapsed_ms(apply_started);

        // 5b. Re-import every plan with the skip policy to verify duplicate-free re-imports.
        let (request_files_before, environment_files_before) = count_workspace_files(root);
        let reimport_started = Instant::now();
        let mut reimport_plans = Vec::new();
        let mut reimport_created = 0u32;
        let mut reimport_overwritten = 0u32;
        let mut reimport_skipped = 0u32;
        for (id, summary) in &parsed_plans {
            let destination = format!("imports/{id}");
            let input = ImportApplyInput {
                import_id: format!("realworld-corpus-{id}-reimport"),
                destination: destination.clone(),
                policy: ImportConflictPolicy::Skip,
                include_environments: true,
            };
            let reimport_start = Instant::now();
            let outcome = apply(&workspace, &summary.plan, &input);
            let reimport_ms = elapsed_ms(reimport_start);
            match outcome {
                Ok(result) => {
                    reimport_created += result.created;
                    reimport_overwritten += result.overwritten;
                    reimport_skipped += result.skipped;
                    let errors: Vec<Value> = result
                        .errors
                        .iter()
                        .map(|error| json!({"path": error.path, "message": error.message}))
                        .collect();
                    if !errors.is_empty() {
                        failures.push(json!({
                            "kind": "reimport-item-failure",
                            "artifactId": id,
                            "errors": errors,
                        }));
                    }
                    reimport_plans.push(json!({
                        "id": id,
                        "ok": result.errors.is_empty(),
                        "destination": destination,
                        "created": result.created,
                        "overwritten": result.overwritten,
                        "skipped": result.skipped,
                        "errors": errors,
                        "reimportMs": reimport_ms,
                    }));
                }
                Err(error) => {
                    failures.push(json!({
                        "kind": "reimport-apply-failure",
                        "artifactId": id,
                        "code": error.code,
                        "message": error.message,
                        "detail": error.detail,
                    }));
                    reimport_plans.push(json!({
                        "id": id,
                        "ok": false,
                        "destination": destination,
                        "error": {
                            "code": error.code,
                            "message": error.message,
                            "detail": error.detail,
                        },
                        "reimportMs": reimport_ms,
                    }));
                }
            }
        }
        let reimport_total_ms = elapsed_ms(reimport_started);
        let (request_files_after, environment_files_after) = count_workspace_files(root);
        let no_duplicates = reimport_created == 0
            && reimport_overwritten == 0
            && request_files_before == request_files_after
            && environment_files_before == environment_files_after;

        let sentinel_after: Vec<(String, String)> = sentinel_files
            .iter()
            .map(|(relative, _)| {
                let bytes = fs::read(root.join(relative)).expect("read sentinel after apply");
                ((*relative).to_owned(), sha256_hex(&bytes))
            })
            .collect();
        assert_eq!(
            sentinel_before, sentinel_after,
            "sentinel files changed during import apply"
        );
        let sentinels: Vec<Value> = sentinel_before
            .iter()
            .zip(sentinel_after.iter())
            .map(|((relative, before), (_, after))| {
                json!({
                    "path": relative,
                    "sha256Before": before,
                    "sha256After": after,
                    "unchanged": before == after,
                })
            })
            .collect();
        let reimport_report = json!({
            "enabled": true,
            "planApplies": reimport_plans,
            "created": reimport_created,
            "overwritten": reimport_overwritten,
            "skipped": reimport_skipped,
            "requestFilesBefore": request_files_before,
            "requestFilesAfter": request_files_after,
            "environmentFilesBefore": environment_files_before,
            "environmentFilesAfter": environment_files_after,
            "noDuplicates": no_duplicates,
            "sentinels": sentinels.clone(),
            "totalMs": reimport_total_ms,
        });

        // 6. Reload the workspace with the public headless API and resolve variables.
        let context = WorkspaceContext::open(root).expect("open headless workspace context");
        let listed = context
            .list_environments()
            .expect("list environments from temp workspace");
        assert!(
            (listed.len() as u64) >= u64_field(minimums, "environmentFiles"),
            "Expected at least {} applied environments, found {}",
            u64_field(minimums, "environmentFiles"),
            listed.len()
        );
        let resolved_local = context
            .resolve_environment(Some("Local"), &[])
            .expect("resolve Bruno Local environment");
        let host = resolved_local
            .values
            .get("host")
            .map(|value| value.value.clone());
        assert_eq!(
            host.as_deref(),
            Some("http://localhost:8081"),
            "Bruno Local environment host did not resolve"
        );
        let overrides = [VariableOverride {
            key: "host".to_owned(),
            value: "http://127.0.0.1:65535".to_owned(),
        }];
        let resolved_override = context
            .resolve_environment(Some("Local"), &overrides)
            .expect("resolve Local with override");
        let host_override = resolved_override
            .values
            .get("host")
            .map(|value| value.value.clone());
        assert_eq!(
            host_override.as_deref(),
            Some("http://127.0.0.1:65535"),
            "variable override did not apply"
        );

        apply_report = json!({
            "enabled": true,
            "workspace": root,
            "created": total_created,
            "overwritten": total_overwritten,
            "skipped": total_skipped,
            "planApplies": plan_applies,
            "environmentApplies": env_applies,
            "errors": apply_errors,
            "totalMs": apply_total_ms,
            "sentinels": sentinels,
            "reimport": reimport_report,
            "workspaceReload": {
                "environmentCount": listed.len(),
                "environmentNames": listed.iter().map(|item| item.name.clone()).collect::<Vec<_>>(),
                "resolvedEnvironment": resolved_local.name,
                "resolvedHost": host,
                "overrideHost": host_override,
            },
            "appliedEnvironmentCount": applied_environment_count,
        });
    }

    // 7. Explicitly assert parse_file rejects a generated file larger than 20 MiB.
    assert_eq!(MAX_IMPORT_BYTES, 20 * 1024 * 1024);
    let probe_dir = match &run_root {
        Some(root) => tempfile::Builder::new()
            .prefix("oversized-probe-")
            .tempdir_in(root)
            .expect("create oversized probe temp dir"),
        None => tempfile::tempdir().expect("create oversized probe temp dir"),
    };
    let probe_path = probe_dir.path().join("oversized-20mib-plus-one.json");
    let probe_file = fs::File::create(&probe_path).expect("create oversized probe file");
    probe_file
        .set_len(MAX_IMPORT_BYTES + 1)
        .expect("size oversized probe file");
    drop(probe_file);
    let probe_size = fs::metadata(&probe_path).expect("probe metadata").len();
    let probe_start = Instant::now();
    let probe_outcome = parse_file(&probe_path);
    let rejection_ms = elapsed_ms(probe_start);
    let error = probe_outcome.expect_err("parse_file must reject files larger than 20 MiB");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(error.message, "The import file is too large");
    assert_eq!(error.detail.as_deref(), Some("Limit: 20 MiB"));
    let rejection = json!({
        "ok": true,
        "limitBytes": MAX_IMPORT_BYTES,
        "probeBytes": probe_size,
        "rejected": true,
        "code": error.code,
        "message": error.message,
        "detail": error.detail,
        "probePath": probe_path,
        "parseMs": rejection_ms,
    });

    // 8. Optional export of selected imported plans into a workspace prepared by run-http.mjs.
    let mut export_report: Option<Value> = None;
    if let Some(export_dir) = std::env::var_os("FERRO_REALWORLD_EXPORT_DIR").map(PathBuf::from) {
        fs::create_dir_all(&export_dir).expect("create export workspace dir");
        fs::create_dir_all(export_dir.join("imported")).expect("create export imported dir");
        let (export_workspace, _info) =
            Workspace::open(&export_dir, |_| {}).expect("open export workspace");
        let requested_ids: Vec<String> = std::env::var("FERRO_REALWORLD_EXPORT_IDS")
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .collect();
        let isolate_exports = std::env::var("FERRO_REALWORLD_EXPORT_ISOLATION")
            .map(|value| value == "1" || value.eq_ignore_ascii_case("true"))
            .unwrap_or(false);
        let mut exported = Vec::new();
        for id in &requested_ids {
            let Some((_, summary)) = parsed_plans.iter().find(|(plan_id, _)| plan_id == id) else {
                exported.push(json!({
                    "id": id,
                    "ok": false,
                    "error": "artifact was not parsed",
                }));
                continue;
            };
            let destination = if isolate_exports {
                fs::create_dir_all(export_dir.join("imported").join(id))
                    .expect("create isolated export destination");
                format!("imported/{id}")
            } else {
                "imported".to_owned()
            };
            let input = ImportApplyInput {
                import_id: format!("realworld-http-{id}"),
                destination: destination.clone(),
                policy: ImportConflictPolicy::Rename,
                include_environments: isolate_exports,
            };
            let export_start = Instant::now();
            let outcome = apply(&export_workspace, &summary.plan, &input);
            let export_ms = elapsed_ms(export_start);
            match outcome {
                Ok(result) => exported.push(json!({
                    "id": id,
                    "format": summary.actual_format,
                    "ok": true,
                    "destination": destination,
                    "created": result.created,
                    "overwritten": result.overwritten,
                    "skipped": result.skipped,
                    "environments": result.environments,
                    "errors": result.errors.iter().map(|error| json!({"path": error.path, "message": error.message})).collect::<Vec<_>>(),
                    "firstRequest": result.first_request,
                    "applyMs": export_ms,
                })),
                Err(error) => exported.push(json!({
                    "id": id,
                    "format": summary.actual_format,
                    "ok": false,
                    "destination": destination,
                    "error": {
                        "code": error.code,
                        "message": error.message,
                        "detail": error.detail,
                    },
                    "applyMs": export_ms,
                })),
            }
        }
        export_report = Some(json!({
            "dir": export_dir,
            "ids": requested_ids,
            "isolated": isolate_exports,
            "applied": exported,
        }));
    }

    let total_ms = elapsed_ms(started);
    let counts = json!({
        "repositories": repositories.len(),
        "verifiedFiles": verified_files,
        "verifiedBytes": verified_bytes,
        "artifacts": artifacts.len(),
        "parsedArtifacts": parsed_plans.len(),
        "formats": parsed_formats.iter().cloned().collect::<Vec<_>>(),
        "plannedRequests": total_planned_requests,
        "warnings": total_warnings,
        "environmentFiles": environment_files.len(),
        "environmentFilesParsed": environment_parse_ok,
        "appliedEnvironments": applied_environment_count,
        "graphqlPayloads": graphql_results.len(),
        "graphqlSchemas": schema_summaries.len(),
        "failureCount": failures.len(),
    });

    let report = json!({
        "ok": failures.is_empty(),
        "schemaVersion": 1,
        "runtimeManifestPath": runtime_manifest_path,
        "corpusRoot": corpus_root,
        "runs": manifest.get("runs").and_then(Value::as_u64).unwrap_or(1),
        "timingsMs": {
            "verify": verify_ms,
            "parse": parse_total_ms,
            "apply": apply_report["totalMs"],
            "rejection": rejection_ms,
            "total": total_ms,
        },
        "counts": counts,
        "repositories": repo_summaries,
        "artifacts": artifact_results,
        "environmentFiles": environment_results,
        "graphql": {
            "payloads": graphql_results,
            "schemas": schema_summaries,
        },
        "apply": apply_report,
        "rejection": rejection,
        "export": export_report,
        "failures": failures,
    });

    if let Some(parent) = results_path.parent() {
        fs::create_dir_all(parent).expect("create results folder");
    }
    let encoded = serde_json::to_vec_pretty(&report).expect("serialize results JSON");
    fs::write(&results_path, encoded).expect("write results JSON");
    println!(
        "realworld corpus: {} repos, {} artifacts, {} requests, {} env files, {} GraphQL payloads, {} failures",
        repositories.len(),
        parsed_plans.len(),
        total_planned_requests,
        environment_parse_ok,
        graphql_results.len(),
        failures.len()
    );
}

struct ImportPlanSummary {
    actual_format: String,
    plan: ImportPlan,
}

/// Count request files and environment files in a workspace tree.
fn count_workspace_files(root: &Path) -> (usize, usize) {
    fn count_requests(dir: &Path) -> usize {
        let Ok(entries) = fs::read_dir(dir) else {
            return 0;
        };
        let mut total = 0usize;
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_dir() {
                total += count_requests(&path);
            } else if file_type.is_file()
                && path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.ends_with(".ferro.json"))
            {
                total += 1;
            }
        }
        total
    }
    fn count_files(dir: &Path) -> usize {
        let Ok(entries) = fs::read_dir(dir) else {
            return 0;
        };
        let mut total = 0usize;
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_dir() {
                total += count_files(&path);
            } else if file_type.is_file() {
                total += 1;
            }
        }
        total
    }
    (
        count_requests(root),
        count_files(&root.join(".ferroapi").join("environments")),
    )
}

fn elapsed_ms(started: Instant) -> f64 {
    (started.elapsed().as_secs_f64() * 1_000_000.0).round() / 1000.0
}

fn str_field<'a>(value: &'a Value, key: &str) -> &'a str {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("missing string field {key}"))
}

fn u64_field(value: &Value, key: &str) -> u64 {
    value
        .get(key)
        .and_then(Value::as_u64)
        .unwrap_or_else(|| panic!("missing integer field {key}"))
}

fn expected_format_name(format: ImportFormat) -> &'static str {
    match format {
        ImportFormat::OpenApi => "OpenApi",
        ImportFormat::Swagger => "Swagger",
        ImportFormat::Postman => "Postman",
        ImportFormat::PostmanEnvironment => "PostmanEnvironment",
        ImportFormat::Curl => "Curl",
        ImportFormat::Insomnia => "Insomnia",
        ImportFormat::Bruno => "Bruno",
    }
}

#[allow(clippy::needless_range_loop)]
fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = data.to_vec();
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in padded.as_chunks::<64>().0 {
        let mut words = [0u32; 64];
        for (index, word) in chunk.as_chunks::<4>().0.iter().enumerate() {
            words[index] = u32::from_be_bytes(*word);
        }
        for index in 16..64 {
            let s0 = words[index - 15].rotate_right(7)
                ^ words[index - 15].rotate_right(18)
                ^ (words[index - 15] >> 3);
            let s1 = words[index - 2].rotate_right(17)
                ^ words[index - 2].rotate_right(19)
                ^ (words[index - 2] >> 10);
            words[index] = words[index - 16]
                .wrapping_add(s0)
                .wrapping_add(words[index - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for (&constant, &word) in K.iter().zip(words.iter()) {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let choice = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(choice)
                .wrapping_add(constant)
                .wrapping_add(word);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let majority = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(majority);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }
    state
        .iter()
        .map(|word| format!("{word:08x}"))
        .collect::<Vec<_>>()
        .join("")
}
