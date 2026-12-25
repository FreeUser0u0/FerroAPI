# Security Policy

FerroAPI is a local-first Windows API client. Network access, filesystem access, template resolution, import/export, streaming, headless execution, and MCP live in the Rust core; the React webview is view state only.

## Supported versions

| Version                    | Supported |
| -------------------------- | --------- |
| `v0.1.0` (current release) | Yes       |

## Reporting a vulnerability

Please do not open a public issue for a security vulnerability, and never include real credentials or secrets in a report.

Use GitHub's private vulnerability reporting on this repository (**Security → Report a vulnerability**). If that is unavailable, contact the repository owner privately through GitHub ([@FreeUser0u0](https://github.com/FreeUser0u0)).

Include the affected version, steps to reproduce using fake data, and the observed impact. Do not test against systems or data you do not own or have permission to test.

## Security design and limitations

- **Workspace secrets:** environment secrets live in `*.secrets.json`, ignored by the generated `.ferroapi/.gitignore`. Tracked workspace files contain public values and metadata only. `ferro run` and `ferro mcp` do not modify the workspace.
- **Redaction:** known secrets and credential-like values are redacted across desktop IPC, stream events, CLI reports, MCP views, and code snippets. Redaction is known-value and key-name based, not a blanket sanitizer; review generated snippets and outputs before sharing.
- **Headless output (`SA-07`–`SA-09`):** headless reports strip `Set-Cookie`/`Set-Cookie2` headers and recompute reported header sizes; binary previews redact raw bytes before bounded base64 previews; generated snippets redact literal credentials and report whether redaction actually occurred.
- **MCP `--read-only`:** read-only mode exposes `workspace_tree`, `request_get`, and `environments_list` only; `request_run` is hidden and rejected. Inspection views omit auth, header, body, and environment values plus GraphQL payload text. `ferro mcp` requires an explicit `--workspace` or a discoverable `.ferroapi/workspace.json` marker, and no current-folder fallback is used.
- **Workspace guardrails:** every user workspace path passes through the Rust workspace guard, response and stream outputs are bounded, and GraphQL validation runs before any network request.
- **Unsigned builds:** the `v0.1.0` NSIS and MSI installers are unsigned because no Authenticode certificate is available. Verify the published SHA-256 sidecar before running an installer; SHA-256 confirms file integrity, not publisher identity. Windows SmartScreen may show an unknown-publisher warning.
- **Streaming scope:** live WebSocket/SSE streaming is available in the desktop GUI only and is not exposed through the headless CLI or MCP server.
