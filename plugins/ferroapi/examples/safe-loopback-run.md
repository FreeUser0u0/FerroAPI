# Safe loopback execution example

Only use this pattern after the user explicitly approves a network check and you are
using a disposable workspace with loopback fixtures and fake credentials.

1. Make a read-only config for inspection (default `mcp.json`).
2. For the approved check only, use a separate config without `--read-only`:

```json
{
  "mcpServers": {
    "ferroapi-approved-run": {
      "transport": "stdio",
      "command": "ferro",
      "args": ["mcp", "--workspace", "C:\\Dev\\my-api-sandbox"],
      "env": {}
    }
  }
}
```

3. Confirm `tools/list` now includes `request_run` and review its closed schema.
4. Run one saved request against a loopback fixture:

```json
{
  "jsonrpc": "2.0",
  "id": 10,
  "method": "tools/call",
  "params": {
    "name": "request_run",
    "arguments": {
      "path": "requests/health.ferro.json",
      "environment": "dev",
      "variables": { "id": "42" }
    }
  }
}
```

5. Check `structuredContent` for status, timing,
   bounded preview and redaction behavior. Report `[REDACTED]` markers, never raw secrets.
6. Stop the non-read-only server and return to the read-only config.

Streaming note: live WebSocket and SSE connections are desktop-GUI only. `ferro mcp`
and `ferro run` do not expose `stream_ws_*` or `stream_sse_*`; do not report a headless
stream test as executed.
