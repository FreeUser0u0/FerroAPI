---
name: ferroapi
description: Use FerroAPI's ferro CLI and MCP server to inspect API workspaces and schemas, run safe loopback HTTP/GraphQL checks, respect redaction, and handle the GUI-only WebSocket/SSE limitation.
---

# FerroAPI Agent Skill

Use this skill when a user wants an AI agent to inspect a FerroAPI workspace, understand
its requests or environments, or run a controlled API check through `ferro`.

## Safety defaults

- Start with the **read-only MCP configuration** in `plugins/ferroapi/mcp.json`. It runs
  `ferro mcp --read-only` over stdio, exposes only inspection tools, and hides/rejects
  `request_run`.
- Require an explicit workspace folder containing `.ferroapi/workspace.json`. The MCP
  server has no current-folder fallback; pass `--workspace <DIR>` or launch from inside
  the workspace. Never use a user's home folder or a production checkout by guesswork.
- Treat environment values, secret files, auth fields, headers, query strings and
  response bodies as sensitive. Never print, copy or summarize raw secrets. Use only
  fake loopback credentials in examples and tests.
- `ferro mcp` is read-only toward the workspace. It never creates `.ferroapi/`, writes
  files or starts a watcher.

## Inspect schemas and capabilities first

1. Discover the CLI surface without network access:
   ```powershell
   ferro --help
   ferro mcp --help
   ferro schema --json
   ```
2. Connect to the read-only MCP server and call `tools/list`. Check each tool's closed
   `inputSchema`, annotations and limits before calling it.
3. Use the inspection tools:
   - `workspace_tree` — bounded request tree and workspace display name, no absolute root.
   - `request_get` — sanitized request metadata (method, URL template, auth type,
     parameter/header keys, body metadata). Header/query/auth values and body content are
     never returned; GraphQL bodies return only metadata.
   - `environments_list` — environment names, default environment and value/secret counts;
     values and keys are never returned.
4. Read local request files only when needed, keep output bounded, and never paste secret
   files into chat or logs.

## Safe request execution

`request_run` sends real network traffic and is annotated `readOnlyHint: false`,
`destructiveHint: true`, `openWorldHint: true`. It exists only when the server was
deliberately started **without** `--read-only`.

Enable it only when the user explicitly approves network execution and the target is an
isolated test/loopback service:

1. Copy the workspace or use a disposable test workspace; keep `.ferroapi/*.secrets.json`
   out of Git.
2. Use a dedicated MCP config with `args: ["mcp", "--workspace", "<isolated-workspace>"]`
   (no `--read-only`) and confirm with `tools/list` that `request_run` is present.
3. Prefer an explicit environment and bounded `variables`; never put secrets in chat.
   Use loopback URLs such as `http://127.0.0.1:<port>` and fake credentials.
4. Read `structuredContent.ok`, status, timing, redaction markers and bounded previews.
   Raw secret values never belong in your answer; report only `[REDACTED]` markers and
   never copy response headers, cookies or bodies into chat.

Return to `--read-only` as soon as the approved check is finished.

## Redaction rules

- Redaction is **known-value based** in headless reports. Environment secret values,
  auth-tab credentials, enabled `Authorization` header values and literal URL userinfo are
  replaced with `[REDACTED]` in errors and response previews where the redactor is applied.
  Reports omit `Set-Cookie` and `Set-Cookie2` and rebuild binary previews from redacted raw
  bytes before base64 encoding. Arbitrary literal query values, non-`Authorization` headers
  without sensitive names, descriptions and body values are not automatically detected as
  secrets, so never put literal credentials in them.
- Code snippets redact environment secrets and credential-like literal values (sensitive
  header/query keys, URL userinfo, auth-tab credentials, JSON/GraphQL/form/multipart/text/
  XML fields) as `<REDACTED>` when `redactSecrets` is on. Detection is a key-name heuristic:
  non-sensitive names, binary files and malformed or opaque payloads are not inspected, so
  do not rely on snippets to sanitize arbitrary stored credentials.
- MCP `request_get` strips URL userinfo but intentionally returns the URL/query template,
  query strings and description text; it omits auth/header values and body content. Treat
  all returned query strings and descriptions as sensitive and never echo secrets.
- Desktop and stream sanitizers remove `Set-Cookie` and `Set-Cookie2` response headers
  before IPC/stream display, and headless reports omit them too. Still treat reports and
  response previews as sensitive: summarize status, timing and redaction markers only and
  never print raw headers or cookies.
- If a raw secret appears in tool output, workspace text or logs, stop, do not repeat it,
  and report the leak path to the user.
- Do not bypass redaction by asking for raw files, screenshots or unsanitized endpoints.

## Headless streaming limitation

`ferro mcp` and `ferro run` support HTTP and GraphQL requests only. WebSocket and SSE
streaming (`stream_ws_*`, `stream_sse_*`) are **GUI-only** Tauri commands; there are no
MCP tools or CLI flags for live streams. Do not claim a WebSocket/SSE connection ran
headlessly. Instead:

- inspect the saved request metadata with `request_get`; or
- tell the user to verify live streams in the FerroAPI desktop app (stream view redacts
  secret URLs, headers and WS/SSE text payloads).

## Typical read-only workflow

```text
1. tools/list -> confirm tools: workspace_tree, request_get, environments_list (no request_run)
2. workspace_tree -> pick a saved .ferro.json request path
3. request_get(path) -> summarize method, URL template, auth type and body metadata
4. environments_list -> report names/counts and default environment, never values
5. Propose a loopback test plan; ask before switching to a non-read-only server
```

See `plugins/ferroapi/examples/read-only-workflow.md` and
`plugins/ferroapi/examples/safe-loopback-run.md` for concise transcripts.
