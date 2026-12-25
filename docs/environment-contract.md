# FerroAPI Environment, Template and Snippet Contract

This document defines the public contract for environments, template resolution and code
snippets. Command names, argument names, field names and file formats in this document are
the public contract between the TypeScript wrappers in `src/lib/tauri/` and the Rust
commands in `src-tauri/src/commands/`. Changing them requires updating both sides, this
document and the TypeScript types in the same change.

The [IPC contract](ipc-contract.md) and [workspace contract](workspace-contract.md) remain
in force.

## Goal

Environments hold named values such as `baseUrl` and `apiToken`. Requests use
`{{variable}}` tokens; Rust resolves them at send time. Public values are tracked in
Git, secret values live in a sibling `*.secrets.json` file that the generated
`.ferroapi/.gitignore` already ignores. The active environment is local to the machine,
never committed.

## On-disk layout

```
<workspace>/
├─ .ferroapi/
│  ├─ workspace.json                         tracked; optional defaultEnvironment
│  ├─ .gitignore                             contains "*.secrets.json"
│  └─ environments/
│     ├─ staging.json                        tracked
│     └─ staging.secrets.json                ignored by Git
└─ any/folders/*.ferro.json
```

An environment is `<name>.json`; its optional secrets are `<name>.secrets.json`.
There is no `name` field inside the file: the file name is the display name.

Canonical environment JSON (UTF-8 without BOM, LF, 2-space indent, one trailing
newline, unknown fields preserved):

```json
{
  "version": 1,
  "values": [
    {
      "key": "baseUrl",
      "value": "https://api.example.com",
      "enabled": true
    }
  ]
}
```

The secrets file has exactly the same shape and lives next to the public file.

`workspace.json` may contain a tracked default environment:

```json
{
  "version": 1,
  "name": "Example API",
  "defaultEnvironment": "staging"
}
```

App-local state adds an active-environment map keyed by canonical workspace root:

```json
{
  "version": 1,
  "lastWorkspace": "C:\\Dev\\api",
  "activeEnvironments": {
    "C:\\Dev\\api": "staging"
  }
}
```

Opening or closing a workspace preserves `activeEnvironments`; `workspace_close` only
clears `lastWorkspace`. The map is pruned only when the user deletes an environment.

## Environment naming and paths

- Names follow the workspace display-name rules: 1-120 characters, no leading dot, no
  trailing dot or space, no path characters, no reserved device names.
- A name ending in `.json` is stored once: `dev.json` becomes `dev.json`, not
  `dev.json.json`.
- A name ending in `.secrets` is rejected so a public file can never be mistaken for a
  secret file.
- Commands accept the display name, never a path. The Rust core resolves it inside
  `.ferroapi/environments/`, rejects symlinks and verifies the canonical parent stays
  inside that directory.
- Hidden files, temporary files, directories and files without the `.json` suffix are
  ignored by the environment list.
- Environment files are limited to 1 MiB each.

## Variable grammar

- A token is `{{` + optional whitespace + name + optional whitespace + `}}`.
- A name is 1–64 ASCII characters: the first is a letter or `_`; the rest are letters,
  digits, `_`, `.` or `-`.
- Text that does not match the grammar is left untouched and is not reported.
- Resolution is a single pass: values inserted from the environment are never scanned
  again for tokens.
- A token without an enabled value stays exactly as written and is reported as missing.
- Variables are used in order of first appearance; duplicates appear once.
- Environment keys must match the same grammar. Duplicate keys are allowed; the last
  enabled value wins. Secret values are merged after public values, so a secret key
  overrides a public key with the same name.

Resolved fields: `url`, enabled or disabled `params` keys and values, `headers` keys and
values, all auth credential fields, raw JSON/text/XML bodies, GraphQL `query`, `variables`
and `operationName`, form field keys and values, and multipart text field keys and values.
`description`, `settings`, `method`, `version` and multipart `filePath` are not resolved.

## Wire models

```ts
interface EnvironmentValue {
  key: string
  value: string
  enabled: boolean
}

interface EnvironmentSummary {
  name: string
  valueCount: number // all public values, including disabled ones
  secretCount: number // all secret values, including disabled ones
}

interface EnvironmentList {
  environments: EnvironmentSummary[] // sorted case-insensitively
  active: string | null
  default: string | null // workspace.json defaultEnvironment, even when not active
}

interface LoadedEnvironment {
  name: string
  hash: string // BLAKE3 hex of the public file bytes
  secretHash: string | null // null when no secrets file exists
  modifiedAt: number // public file mtime, epoch milliseconds
  values: EnvironmentValue[]
  secrets: EnvironmentValue[]
}

interface TemplateVariable {
  name: string
  secret: boolean
}

interface TemplateResult {
  request: RequestFile // resolved copy; draft is never mutated
  environment: string | null
  used: TemplateVariable[] // deduplicated, first-appearance order
  missing: string[] // deduplicated, first-appearance order
}

type SnippetLanguage = 'curl' | 'python' | 'javascript'

interface SnippetInput {
  request: RequestFile
  language: SnippetLanguage
  environment?: string
  redactSecrets?: boolean // defaults to true
}

interface SnippetResult {
  language: SnippetLanguage
  code: string
  environment: string | null
  used: TemplateVariable[]
  missing: string[]
  redacted: boolean
}
```

## Commands

| Command                | JavaScript arguments                                             | Resolves to         |
| ---------------------- | ---------------------------------------------------------------- | ------------------- |
| `environment_list`     | none                                                             | `EnvironmentList`   |
| `environment_load`     | `{ name }`                                                       | `LoadedEnvironment` |
| `environment_create`   | `{ name }`                                                       | `LoadedEnvironment` |
| `environment_save`     | `{ name, values, secrets, baseHash, secretBaseHash, force }`     | `LoadedEnvironment` |
| `environment_delete`   | `{ name }`                                                       | `null`              |
| `environment_activate` | `{ name }` (`null` clears)                                       | `string \| null`    |
| `template_resolve`     | `{ input: { request, environment? } }`                           | `TemplateResult`    |
| `codegen_snippet`      | `{ input: { request, language, environment?, redactSecrets? } }` | `SnippetResult`     |

`environment_list`, `environment_load`, `environment_create`, `environment_save`,
`environment_delete` and `environment_activate` return `NO_WORKSPACE` without an open
workspace. `template_resolve` and `codegen_snippet` work for a scratch request with no
workspace; an explicit `environment` then returns `NOT_FOUND`.

## Environment semantics

### Active environment

Resolution order for the active environment:

1. the remembered name for this canonical workspace root, when that environment exists;
2. `defaultEnvironment` from `.ferroapi/workspace.json`, when it exists;
3. none.

`environment_list` reports this resolved value as `active`. Activating a name validates
that the environment exists and writes the app-local map. Activating `null` clears the
entry. Deleting the remembered environment clears its map entry; the next list falls back
to the default or none.

Environment files are re-read on every load, send or list. External edits are picked up
when the environment manager is reopened or refreshed, on the next send, or when the
workspace is reopened. FerroAPI does not watch `.ferroapi/environments/`.

### Create

- Creates `.ferroapi/environments/<name>.json` with `version: 1` and `values: []`.
- Creates the `environments` folder lazily.
- Never overwrites; an existing public or secret file returns `CONFLICT`.
- Does not create a secrets file.

### Load

- Missing public file returns `NOT_FOUND`.
- Missing secrets file is not an error: `secrets: []` and `secretHash: null`.
- Malformed JSON returns `PARSE` with the file path; an oversized file returns
  `INVALID_INPUT`. Errors never contain values.

### Save

- `baseHash` is the public hash from load; `secretBaseHash` is the secret hash, or `null`
  when no secrets file existed.
- If `force` is false and either existing file's hash differs from its base hash, return
  `CONFLICT` (`"Environment changed on disk since it was loaded"`) and write nothing.
- A missing public file returns `NOT_FOUND`; a missing secret file when
  `secretBaseHash` is non-null is a conflict unless `force` is true.
- Validate names and every non-empty key. An empty key is `INVALID_INPUT`.
- Write the public file atomically with canonical bytes. If `secrets` is empty, remove an
  existing secrets file; otherwise write the secrets file atomically with canonical bytes.
- Return the new hashes, mtime and arrays.
- Unknown fields in existing files are preserved.

### Delete

- Missing public file returns `NOT_FOUND`; a missing secrets file is ignored.
- Both files are moved to the OS Recycle Bin.
- The remembered active entry is removed. The command returns `null`.

## Template resolution

Input `environment` semantics:

- omitted: use the active environment;
- a name: use that environment; a missing name is `NOT_FOUND`;
- no workspace and omitted: resolve with no environment.

In `TemplateResult.request`:

- public values are inserted verbatim;
- secret values are replaced by exactly `********`;
- missing tokens stay exactly as written.

`used` includes every token that matched a value; `secret` is true only for values sourced
from the secrets file. `missing` lists names with no enabled value. `template_resolve`
never errors because of missing variables.

## HTTP send integration

`SendRequestInput.environmentOverride` now has meaning:

- omitted: resolve with the active environment;
- a name: resolve with that environment; missing is `NOT_FOUND`;
- no workspace and omitted: resolve with no environment.

Rust resolves the request before building it. If any variable is missing, `http_send`
returns `INVALID_INPUT` (`"Missing environment variables"`, detail is the sorted
comma-separated names) without starting a network request. Secret values are used for the
actual request but never appear in errors or logs.

After missing-variable checks, GraphQL bodies are validated and encoded as a compact JSON
payload with `Content-Type: application/json`. Empty queries and invalid or non-object
variables return `INVALID_INPUT` before any network request and never echo query, variables
or operation name contents.

The open workspace root is passed to the HTTP builder, so binary bodies and multipart file
parts work when a request file provides a valid workspace-relative path. Binary and
multipart file controls are available in the request editor.

## Code snippets

`codegen_snippet` builds the effective request the same way the HTTP client does:

- enabled query params are appended to the URL as stored, without re-encoding;
- an API key in the query is appended after the params;
- enabled headers keep their order; an explicit enabled `Authorization` header suppresses
  the auth tab;
- Bearer, Basic and API-key header auth add the same headers the HTTP client would send;
- JSON, text, XML and GraphQL bodies are emitted as raw data (credential-like values are
  replaced with `<REDACTED>` when `redactSecrets` is on, as described below); GraphQL uses
  the compact JSON payload with `Content-Type: application/json` and is validated by the
  same rules as sending, so an empty query or invalid/non-object variables return
  `INVALID_INPUT` for snippets too;
- form bodies use `application/x-www-form-urlencoded` encoding;
- multipart parts include both text fields and workspace-relative file parts;
- binary bodies and multipart file parts reference workspace-relative paths (validated to
  reject empty, absolute, drive-letter or `.`/`..` paths) and add a run-from-workspace-root
  note to the snippet.

Template resolution follows the same rules as `template_resolve`, except that secret
values become exactly `<REDACTED>` when `redactSecrets` is true. This applies inside
GraphQL query, variables and operation name strings as well.

When `redactSecrets` is true (the default), literal credential-like values are also
replaced with `<REDACTED>`:

- enabled headers and query params whose names match the sensitive-key heuristic, plus
  URL userinfo and sensitive-name query or fragment parameters already in the URL;
- auth-tab credentials: a Bearer token, Basic password (the Basic username stays
  readable) and API-key value;
- enabled `Authorization` headers keep a leading scheme (`Bearer`, `Basic`, and so on)
  and replace the credential part; values without a scheme become `<REDACTED>`;
- sensitive-key values in JSON bodies and GraphQL variables, literal sensitive-name
  arguments in GraphQL query strings, form and multipart fields, plain-text `key=value`
  or `key: value` fields, and credential-like XML element text. Percent-encoded query or
  fragment parameter names are decoded for matching while the key text stays as written.

The key heuristic normalizes ASCII case and punctuation and matches exact names, common
suffixes and delimited words for credentials such as authorization, cookie, token,
secret, password/pass/pw/passwd/pwd/passphrase, API/access/secret/private key, client
secret, credential(s), signature and session IDs. Non-sensitive keys and example data (for
example `q=1`, `{"name":"Ferro"}` and `<note>hello</note>`) are preserved, and unresolved
`{{name}}` tokens are kept as written instead of being treated as literal secrets.

`redacted` is true only when at least one secret template variable or literal credential
value was actually replaced. It is false when redaction is requested but nothing matched,
and whenever redaction is off. With redaction off, values are inserted as-is (including
GraphQL payload strings) and `redacted` is false. Missing variables remain as `{{name}}`
tokens and are listed in `missing`; snippet generation still succeeds.

Residual limitation: literal redaction is heuristic and only inspects request structures
emitted by the generator. Credentials stored under non-sensitive names, inside binary
files, inside malformed JSON or unusual XML/text layouts, or embedded in opaque values are
not detected automatically. Store real secrets as environment secret values or auth
fields when possible, and review generated snippets before sharing them.

### Output shapes

All snippets end with a newline and use the resolved method and URL.

**cURL** uses POSIX single quotes and escapes `'` as `'\''`:

```sh
curl --request POST \
  --url 'https://api.example.com/items?q=1' \
  --header 'Content-Type: application/json' \
  --data-raw '{"name":"Ferro"}'
```

**Python** uses `requests`, a JSON-style string literal for data and a headers dict:

```python
import requests

response = requests.request(
    "POST",
    "https://api.example.com/items?q=1",
    headers={
        "Content-Type": "application/json",
    },
    data='{"name":"Ferro"}',
    timeout=30,
)

print(response.status_code)
print(response.text)
```

**JavaScript** uses `fetch` and a JSON-style string literal:

```javascript
const response = await fetch('https://api.example.com/items?q=1', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
  },
  body: '{"name":"Ferro"}',
})

console.log(response.status, await response.text())
```

GraphQL snippets place the compact payload in the normal `--data-raw`, `data` and `body`
fields and add `Content-Type: application/json` when no enabled `Content-Type` header is
present. For example, a query with an operation name and variables emits:

```text
{"query":"query Viewer($id: ID!) { viewer(id: $id) { id } }","operationName":"Viewer","variables":{"id":"1"}}
```

Empty variables become `{}`, blank operation names are omitted, and invalid or non-object
variables or an empty query return `INVALID_INPUT` before generating code.

Multipart snippets use `--form 'key=value'` or `--form 'key=@path'`, a `files` list of
`(key, (None, value))` or `(key, open(path, 'rb'))` entries, and `FormData` with
`form.append(key, value)` or `form.append(key, await readFile(path), filename)`
respectively, with no auto `Content-Type` header. Binary file bodies use
`--data-binary '@path'`, `open(path, 'rb')` and `await readFile(path)` with their detected
MIME type as `Content-Type` when no enabled `Content-Type` header is present.

## Errors

No new error codes. Environment, template and snippet operations use:

- `INVALID_INPUT` for invalid names, keys, oversized inputs, invalid snippet file paths or
  GraphQL payload validation failures in snippets;
- `NOT_FOUND` for a missing environment or public file;
- `CONFLICT` for create collisions and stale environment saves;
- `NO_WORKSPACE` when an environment command needs a workspace;
- `PARSE` for malformed JSON, with a path;
- `IO` for filesystem failures, with a path where useful.

Error messages and details never include environment values or secrets.

## Limits

| Limit                    | Value          |
| ------------------------ | -------------- |
| Environment file size    | 1 MiB          |
| Environment display name | 120 characters |
| Variable name length     | 64 characters  |
| Template pass            | single pass    |
| Secret mask              | `********`     |

## Non-goals

- Watching `.ferroapi/environments/` for external edits (refresh or next send picks them up).
- Setting `defaultEnvironment` from the UI; edit `.ferroapi/workspace.json`.
- OAuth, certificates, proxies or request inheritance.
- Environment folders, ordering, or per-request environment overrides in the UI.
- Schema-aware GraphQL validation or introspection; GraphQL payloads are validated as JSON
  only, not against a schema.
