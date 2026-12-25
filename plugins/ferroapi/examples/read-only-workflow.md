# Read-only inspection example

Configure the MCP host with `plugins/ferroapi/mcp.json`, replacing
`${FERROAPI_WORKSPACE}` with an absolute workspace path such as
`C:\Dev\my-api` and `ferro` with the full binary path if it is not on `PATH`.

The server starts with:

```text
ferro mcp --read-only --workspace C:\Dev\my-api
```

Example JSON-RPC messages (newline-delimited over stdio):

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"agent-host","version":"1.0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"workspace_tree","arguments":{}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"environments_list","arguments":{}}}
```

Expected results:

- `tools/list` contains `workspace_tree`, `request_get` and `environments_list` only.
- `request_run` is hidden; calling it returns JSON-RPC error `-32602`.
- Output contains metadata, workspace-relative paths and counts, never environment values
  or raw secrets.

Use `request_get` with a path from the tree, for example:

```json
{
  "jsonrpc": "2.0",
  "id": 5,
  "method": "tools/call",
  "params": { "name": "request_get", "arguments": { "path": "requests/list.ferro.json" } }
}
```

Keep responses bounded and summarize the sanitized metadata only.
