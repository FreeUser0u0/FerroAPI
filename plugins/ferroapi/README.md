# FerroAPI Agent Plugin

A small, self-contained agent plugin package that pairs a read-only-by-default MCP
configuration with a reusable skill for inspecting and safely testing FerroAPI
workspaces.

## Layout

```text
plugins/ferroapi/
  plugin.json                  Plugin manifest (id, version, entry points, defaults)
  mcp.json                     Generic stdio MCP host configuration (read-only default)
  README.md                    This guide
  skills/ferroapi/SKILL.md     Reusable agent skill
  examples/
    read-only-workflow.md      Read-only inspection JSON-RPC transcript example
    safe-loopback-run.md       Opt-in, explicit loopback execution example
```

Validation and smoke commands:

```powershell
pnpm plugin:validate
pnpm plugin:smoke
```

`scripts/plugins/ferroapi-plugin.test.mjs` runs in `pnpm test:run` and validates the
manifest, MCP config, skill structure and example references. `plugin:smoke` needs a
local `ferro` binary; build one first with
`cargo build --manifest-path src-tauri/Cargo.toml --bin ferro` (or point `FERRO_BIN` at a
release binary).

## MCP configuration

`mcp.json` is a generic stdio MCP server entry. Adapt the wrapper key names to your
agent host if it uses a different schema:

```json
{
  "mcpServers": {
    "ferroapi": {
      "transport": "stdio",
      "command": "ferro",
      "args": ["mcp", "--read-only", "--workspace", "${FERROAPI_WORKSPACE}"],
      "env": {}
    }
  }
}
```

Before starting the server:

- Replace `${FERROAPI_WORKSPACE}` with the absolute path of the workspace folder that
  contains `.ferroapi/workspace.json`. The command requires an explicit workspace or a
  discoverable marker; there is no current-folder fallback.
- If `ferro` is not on `PATH`, replace `command` with the full path to `ferro.exe`
  (for example `C:\Dev\FerroAPI\src-tauri\target\release\ferro.exe`).
- Keep `--read-only` unless the user explicitly approves network execution. Read-only
  mode exposes only `workspace_tree`, `request_get` and `environments_list`; it hides
  and rejects `request_run`.
- Keep `env` empty. Transport is stdio only; the plugin never opens a network port,
  and it stores no credentials or secrets. Workspace secrets remain in local
  `.ferroapi/environments/*.secrets.json` files outside Git and are never returned raw.

To allow a deliberate loopback check, use a separate disposable config that removes
`--read-only` and points at an isolated workspace with fake credentials. See
`examples/safe-loopback-run.md`. Return to the read-only default afterward.

## Skill

`skills/ferroapi/SKILL.md` teaches an agent to:

- inspect `ferro --help`, `ferro mcp --help`, `ferro schema --json` and MCP `tools/list`
  before any action;
- use the sanitized inspection tools and summarize metadata only;
- respect secret redaction, omitted `Set-Cookie` headers, redacted binary previews and
  bounded output, keeping in mind that redaction is key-name based and not a blanket
  sanitizer;
- gate `request_run` behind explicit approval and loopback-only testing;
- report WebSocket/SSE streaming as **desktop-GUI only** (no headless MCP/CLI streaming).

Install the package by copying `plugins/ferroapi` into the agent host's plugin/skill
directory, then point its MCP config at `mcp.json` after substituting the workspace path.
