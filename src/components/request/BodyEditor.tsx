import { useState } from 'react'
import { open } from '@tauri-apps/plugin-dialog'
import { LoaderCircle, Plus, Upload, X } from 'lucide-react'
import { toast } from 'sonner'
import type {
  KeyValuePair,
  MultipartField,
  MultipartFieldKind,
  RequestBody,
  WorkspaceFileRef,
} from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { relativizeFile } from '@/lib/tauri/workspace'
import { formatBytes } from '@/lib/format'
import { classifyBodyType, classifyMime, classifyPath, type FileIconId } from '@/lib/fileIcons'
import { useRequestStore } from '@/stores/requestStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { CodeEditor, type CodeLanguage } from './CodeEditor'
import { KeyValueEditor } from './KeyValueEditor'
import { TemplateVariableInput } from './TemplateVariableInput'
import { inputClassName, labelClassName } from '@/components/ui/formStyles'
import { FileTypeIcon } from '@/components/ui/FileTypeIcon'

type RawBody = Extract<RequestBody, { type: 'json' | 'text' | 'xml' }>
type GraphqlBody = Extract<RequestBody, { type: 'graphql' }>

const BODY_TYPE_OPTIONS: ReadonlyArray<{ id: RequestBody['type']; label: string }> = [
  { id: 'none', label: 'None' },
  { id: 'json', label: 'JSON' },
  { id: 'text', label: 'Text' },
  { id: 'xml', label: 'XML' },
  { id: 'graphql', label: 'GraphQL' },
  { id: 'formUrlEncoded', label: 'Form URL encoded' },
  { id: 'multipart', label: 'Multipart' },
  { id: 'binary', label: 'Binary' },
]

function isRawBody(body: RequestBody): body is RawBody {
  return body.type === 'json' || body.type === 'text' || body.type === 'xml'
}

function resolveFileIcon(
  path: string,
  fileRef: WorkspaceFileRef | null,
  fallback: FileIconId,
): FileIconId {
  if (fileRef) {
    const fromMime = classifyMime(fileRef.mime)
    if (fromMime !== 'file') {
      return fromMime
    }
  }

  return path ? classifyPath(path) : fallback
}

function currentRaw(body: RequestBody): string {
  if (isRawBody(body)) {
    return body.raw
  }

  return body.type === 'graphql' ? body.query : ''
}

function existingPairs(body: RequestBody): KeyValuePair[] {
  if (body.type === 'formUrlEncoded') {
    return body.fields
  }

  if (body.type === 'multipart') {
    return body.fields.map(({ key, value, enabled }) => ({ key, value, enabled }))
  }

  return []
}

function rawLanguage(type: RawBody['type']): CodeLanguage {
  return type === 'json' ? 'json' : type === 'xml' ? 'xml' : 'text'
}

function rawPlaceholder(type: RawBody['type']): string {
  if (type === 'json') {
    return '{ "key": "value" }'
  }

  if (type === 'xml') {
    return '<root><item>value</item></root>'
  }

  return 'Request body'
}

function reportFileError(error: unknown): void {
  if (error instanceof IpcError) {
    toast.error(`${error.code}: ${error.message}`, {
      ...(error.detail ? { description: error.detail } : {}),
    })
    return
  }

  toast.error(error instanceof Error ? error.message : 'Could not choose the file')
}

export function BodyEditor() {
  const body = useRequestStore((state) => state.draft.body)
  const setBody = useRequestStore((state) => state.setBody)
  const workspaceOpen = useWorkspaceStore((state) => state.info !== null)
  const [fileRefs, setFileRefs] = useState<Record<string, WorkspaceFileRef>>({})

  function selectBodyType(next: RequestBody['type']): void {
    if (next === body.type) {
      return
    }

    if (next === 'none') {
      setBody({ type: 'none' })
      return
    }

    if (next === 'formUrlEncoded') {
      setBody({ type: 'formUrlEncoded', fields: existingPairs(body) })
      return
    }

    if (next === 'multipart') {
      const fields: MultipartField[] = existingPairs(body).map((pair) => ({
        ...pair,
        kind: 'text',
      }))
      setBody({ type: 'multipart', fields })
      return
    }

    if (next === 'binary') {
      setBody({ type: 'binary', filePath: '' })
      return
    }

    if (next === 'graphql') {
      setBody({ type: 'graphql', query: currentRaw(body), variables: '', operationName: '' })
      return
    }

    const raw = currentRaw(body)

    if (next === 'json') {
      setBody({ type: 'json', raw })
    } else if (next === 'text') {
      setBody({ type: 'text', raw })
    } else if (next === 'xml') {
      setBody({ type: 'xml', raw })
    }
  }

  async function chooseFile(): Promise<WorkspaceFileRef | null> {
    try {
      const selected = await open({
        multiple: false,
        directory: false,
        title: 'Choose a request body file',
      })
      if (typeof selected !== 'string') {
        return null
      }

      const ref = await relativizeFile(selected)
      setFileRefs((current) => ({ ...current, [ref.relative]: ref }))
      return ref
    } catch (error) {
      reportFileError(error)
      return null
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-1.5">
        {BODY_TYPE_OPTIONS.map((option) => {
          const isActive = body.type === option.id

          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={isActive}
              onClick={() => selectBodyType(option.id)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                isActive
                  ? 'border-accent/40 bg-accent/15 text-accent'
                  : 'border-border-subtle bg-surface-1 text-text-muted hover:border-border-subtle hover:text-text-primary'
              }`}
            >
              <FileTypeIcon icon={classifyBodyType(option.id)} size={14} className="shrink-0" />
              {option.label}
            </button>
          )
        })}
      </div>

      <p className="text-[11px] text-text-muted">
        Binary and multipart file bodies are read from the open workspace. Paths are stored relative
        to the workspace root.
      </p>

      <div className="min-h-0 flex-1">
        {body.type === 'none' && (
          <div className="flex h-full items-center justify-center rounded-md border border-dashed border-border-subtle bg-surface-1/30 p-6 text-center">
            <div>
              <FileTypeIcon icon="none" size={20} className="mx-auto text-text-muted" />
              <p className="mt-2 text-xs font-medium text-text-primary">This request has no body</p>
              <p className="mt-1 text-[11px] text-text-muted">
                Choose a body type above to start editing a payload.
              </p>
            </div>
          </div>
        )}

        {isRawBody(body) && <RawBodyEditor body={body} onChange={setBody} />}

        {body.type === 'graphql' && <GraphqlBodyEditor body={body} onChange={setBody} />}

        {body.type === 'formUrlEncoded' && (
          <div className="h-full overflow-auto pr-1">
            <KeyValueEditor
              rows={body.fields}
              onChange={(fields) => setBody({ type: 'formUrlEncoded', fields })}
              ariaLabel="Form field"
              addLabel="Add field"
              emptyMessage="No form fields yet. Add a field to send an application/x-www-form-urlencoded body."
            />
          </div>
        )}

        {body.type === 'multipart' && (
          <MultipartEditor
            fields={body.fields}
            onChange={(fields) => setBody({ type: 'multipart', fields })}
            fileRefs={fileRefs}
            workspaceOpen={workspaceOpen}
            onChooseFile={chooseFile}
          />
        )}

        {body.type === 'binary' && (
          <BinaryBodyEditor
            filePath={body.filePath}
            onChange={(filePath) => setBody({ type: 'binary', filePath })}
            fileRef={fileRefs[body.filePath] ?? null}
            workspaceOpen={workspaceOpen}
            onChooseFile={chooseFile}
          />
        )}
      </div>
    </div>
  )
}

interface BinaryBodyEditorProps {
  filePath: string
  onChange: (filePath: string) => void
  fileRef: WorkspaceFileRef | null
  workspaceOpen: boolean
  onChooseFile: () => Promise<WorkspaceFileRef | null>
}

function BinaryBodyEditor({
  filePath,
  onChange,
  fileRef,
  workspaceOpen,
  onChooseFile,
}: BinaryBodyEditorProps) {
  const [busy, setBusy] = useState(false)
  const fileName = fileRef?.name ?? (filePath ? filePath.split('/').at(-1) : null)

  async function handleChoose(): Promise<void> {
    if (busy) {
      return
    }
    setBusy(true)
    try {
      const ref = await onChooseFile()
      if (ref) {
        onChange(ref.relative)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full items-center justify-center rounded-md border border-dashed border-border-subtle bg-surface-1/30 p-6 text-center">
      <div className="w-full max-w-md">
        <FileTypeIcon
          icon={resolveFileIcon(filePath, fileRef, 'binary')}
          size={22}
          className="mx-auto"
        />
        <p className="mt-2 text-xs font-medium text-text-primary">
          {filePath ? fileName : 'No file chosen'}
        </p>

        {filePath ? (
          <p title={filePath} className="mt-1 truncate font-mono text-[11px] text-text-muted">
            {filePath}
          </p>
        ) : (
          <p className="mt-1 text-[11px] text-text-muted">
            Choose a file inside the workspace to send its bytes as the request body.
          </p>
        )}

        {fileRef && (
          <p className="mt-1 text-[11px] text-text-muted">
            {formatBytes(fileRef.size)} · {fileRef.mime}
          </p>
        )}

        <button
          type="button"
          disabled={!workspaceOpen || busy}
          title={workspaceOpen ? undefined : 'Open a workspace first'}
          onClick={() => void handleChoose()}
          className="mt-3 inline-flex h-8 items-center justify-center gap-1.5 rounded-md border border-border-subtle bg-surface-2 px-3 text-xs font-medium text-text-primary transition-colors hover:bg-surface-2/70 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? (
            <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Upload className="size-3.5" aria-hidden="true" />
          )}
          {filePath ? 'Change file' : 'Choose file'}
        </button>

        {!workspaceOpen && (
          <p className="mt-2 text-[11px] text-status-warning">
            Open a workspace to choose a body file.
          </p>
        )}
      </div>
    </div>
  )
}

interface MultipartEditorProps {
  fields: readonly MultipartField[]
  onChange: (fields: MultipartField[]) => void
  fileRefs: Record<string, WorkspaceFileRef>
  workspaceOpen: boolean
  onChooseFile: () => Promise<WorkspaceFileRef | null>
}

const MULTIPART_KIND_OPTIONS: ReadonlyArray<{ id: MultipartFieldKind; label: string }> = [
  { id: 'text', label: 'Text' },
  { id: 'file', label: 'File' },
]

function MultipartEditor({
  fields,
  onChange,
  fileRefs,
  workspaceOpen,
  onChooseFile,
}: MultipartEditorProps) {
  const [pickingIndex, setPickingIndex] = useState<number | null>(null)

  function updateRow(index: number, patch: Partial<MultipartField>): void {
    onChange(fields.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)))
  }

  function setKind(index: number, kind: MultipartFieldKind): void {
    const row = fields[index]
    if (!row || (row.kind ?? 'text') === kind) {
      return
    }

    const next: MultipartField =
      kind === 'file'
        ? {
            key: row.key,
            value: '',
            enabled: row.enabled,
            kind: 'file',
            filePath: row.kind === 'file' ? (row.filePath ?? '') : '',
          }
        : { key: row.key, value: row.value, enabled: row.enabled, kind: 'text' }
    onChange(fields.map((entry, rowIndex) => (rowIndex === index ? next : entry)))
  }

  function addRow(kind: MultipartFieldKind): void {
    const row: MultipartField =
      kind === 'file'
        ? { key: '', value: '', enabled: true, kind: 'file', filePath: '' }
        : { key: '', value: '', enabled: true, kind: 'text' }
    onChange([...fields, row])
  }

  function removeRow(index: number): void {
    onChange(fields.filter((_, rowIndex) => rowIndex !== index))
  }

  async function chooseRowFile(index: number): Promise<void> {
    if (pickingIndex !== null) {
      return
    }
    setPickingIndex(index)
    try {
      const ref = await onChooseFile()
      if (ref) {
        updateRow(index, { filePath: ref.relative, value: '' })
      }
    } finally {
      setPickingIndex(null)
    }
  }

  return (
    <div className="flex h-full flex-col overflow-auto pr-1">
      <div className="mb-3 flex items-start gap-2 rounded-md border border-border-subtle bg-surface-1/40 px-3 py-2 text-[11px] text-text-muted">
        <FileTypeIcon icon="multipart" size={14} className="mt-px shrink-0" />
        <span>
          Text parts are sent as typed. File parts send the chosen workspace file with its filename.
        </span>
      </div>

      <div className="flex flex-col gap-2">
        <div className="grid grid-cols-[1.5rem_4.5rem_minmax(0,1fr)_minmax(0,1.3fr)_1.75rem] items-center gap-2 px-0.5">
          <span className="sr-only">Enabled</span>
          <span className={labelClassName}>Kind</span>
          <span className={labelClassName}>Key</span>
          <span className={labelClassName}>Value</span>
          <span className="sr-only">Actions</span>
        </div>

        {fields.length === 0 ? (
          <div className="rounded-md border border-dashed border-border-subtle bg-surface-1/40 px-3 py-4 text-xs text-text-muted">
            No multipart fields yet. Add a text field or a file part to build a multipart body.
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {fields.map((row, index) => {
              const kind = row.kind ?? 'text'
              const filePath = row.filePath ?? ''
              const ref = filePath ? fileRefs[filePath] : undefined
              const picking = pickingIndex === index

              return (
                <div
                  key={index}
                  className="grid grid-cols-[1.5rem_4.5rem_minmax(0,1fr)_minmax(0,1.3fr)_1.75rem] items-center gap-2"
                >
                  <input
                    type="checkbox"
                    checked={row.enabled}
                    onChange={(event) => updateRow(index, { enabled: event.target.checked })}
                    aria-label={`Enable multipart field ${index + 1}`}
                    className="size-4 justify-self-center rounded border-border-subtle bg-surface-0 accent-accent"
                  />
                  <select
                    aria-label={`Multipart field ${index + 1} kind`}
                    value={kind}
                    disabled={!row.enabled}
                    onChange={(event) => setKind(index, event.target.value as MultipartFieldKind)}
                    className="h-8 w-full rounded-md border border-border-subtle bg-surface-0 px-1.5 text-[11px] text-text-primary focus:border-accent focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {MULTIPART_KIND_OPTIONS.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <TemplateVariableInput
                    type="text"
                    value={row.key}
                    disabled={!row.enabled}
                    onValueChange={(key) => updateRow(index, { key })}
                    aria-label={`Multipart field ${index + 1} key`}
                    placeholder="field"
                    spellCheck={false}
                    className={inputClassName}
                  />

                  {kind === 'file' ? (
                    <div className="flex min-w-0 items-center gap-1.5">
                      <FileTypeIcon
                        icon={resolveFileIcon(filePath, ref ?? null, 'file')}
                        size={14}
                        className="shrink-0"
                      />
                      <span
                        title={filePath || undefined}
                        className="min-w-0 flex-1 truncate rounded-md border border-border-subtle bg-surface-0 px-2.5 py-1.5 font-mono text-[11px] text-text-primary"
                      >
                        {filePath ? (ref?.name ?? filePath) : 'No file chosen'}
                      </span>
                      <button
                        type="button"
                        disabled={!row.enabled || !workspaceOpen || pickingIndex !== null}
                        title={workspaceOpen ? undefined : 'Open a workspace first'}
                        onClick={() => void chooseRowFile(index)}
                        className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-border-subtle bg-surface-2 px-2 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {picking ? (
                          <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                        ) : (
                          <Upload className="size-3" aria-hidden="true" />
                        )}
                        {filePath ? 'Change' : 'Choose'}
                      </button>
                    </div>
                  ) : (
                    <TemplateVariableInput
                      type="text"
                      value={row.value}
                      disabled={!row.enabled}
                      onValueChange={(value) => updateRow(index, { value })}
                      aria-label={`Multipart field ${index + 1} value`}
                      placeholder="value"
                      spellCheck={false}
                      className={inputClassName}
                    />
                  )}

                  <button
                    type="button"
                    onClick={() => removeRow(index)}
                    aria-label={`Remove multipart field ${index + 1}`}
                    title="Remove row"
                    className="grid size-7 place-items-center justify-self-center rounded-md text-text-muted transition-colors hover:bg-status-danger/10 hover:text-status-danger focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              )
            })}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => addRow('text')}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-accent transition-colors hover:bg-accent/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            Add text field
          </button>
          <button
            type="button"
            disabled={!workspaceOpen}
            title={workspaceOpen ? undefined : 'Open a workspace first'}
            onClick={() => addRow('file')}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-accent transition-colors hover:bg-accent/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            Add file part
          </button>
        </div>

        {!workspaceOpen && (
          <p className="text-[11px] text-status-warning">
            Open a workspace to add file parts or choose files.
          </p>
        )}
      </div>
    </div>
  )
}

interface GraphqlBodyEditorProps {
  body: GraphqlBody
  onChange: (body: RequestBody) => void
}

function GraphqlBodyEditor({ body, onChange }: GraphqlBodyEditorProps) {
  const operationName = body.operationName ?? ''

  function update(
    patch: Partial<Pick<GraphqlBody, 'query' | 'variables' | 'operationName'>>,
  ): void {
    onChange({
      type: 'graphql',
      query: patch.query ?? body.query,
      variables: patch.variables ?? body.variables,
      operationName: patch.operationName ?? operationName,
    })
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex items-center justify-between text-[11px] text-text-muted">
        <span className="inline-flex items-center gap-1.5">
          <FileTypeIcon icon={classifyBodyType('graphql')} size={14} className="shrink-0" />
          GraphQL body
        </span>
        <span className="font-mono uppercase">graphql</span>
      </div>

      <div className="flex min-h-[160px] flex-1 flex-col gap-1">
        <span className={labelClassName}>Query</span>
        <div className="min-h-0 flex-1 overflow-hidden rounded-md border border-border-subtle bg-surface-0 focus-within:border-accent">
          <CodeEditor
            value={body.query}
            onChange={(query) => update({ query })}
            language="graphql"
            ariaLabel="GraphQL query"
            placeholder="query { viewer { id } }"
            className="h-full"
          />
        </div>
      </div>

      <div className="grid shrink-0 gap-3 md:grid-cols-2">
        <div className="flex flex-col gap-1">
          <span className={labelClassName}>Variables (JSON object)</span>
          <div className="h-24 overflow-hidden rounded-md border border-border-subtle bg-surface-0 focus-within:border-accent">
            <CodeEditor
              value={body.variables}
              onChange={(variables) => update({ variables })}
              language="json"
              ariaLabel="GraphQL variables"
              placeholder='{ "id": 1 }'
              className="h-full"
            />
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <span className={labelClassName}>Operation name (optional)</span>
          <TemplateVariableInput
            type="text"
            value={operationName}
            onValueChange={(operationName) => update({ operationName })}
            aria-label="GraphQL operation name"
            placeholder="Viewer"
            spellCheck={false}
            className={inputClassName}
          />
          <p className="text-[11px] text-text-muted">
            Sent as application/json with the query and variables object.
          </p>
        </div>
      </div>
    </div>
  )
}

interface RawBodyEditorProps {
  body: RawBody
  onChange: (body: RequestBody) => void
}

function RawBodyEditor({ body, onChange }: RawBodyEditorProps) {
  function updateRaw(raw: string): void {
    switch (body.type) {
      case 'json':
        onChange({ type: 'json', raw })
        break
      case 'xml':
        onChange({ type: 'xml', raw })
        break
      case 'text':
        onChange({ type: 'text', raw })
        break
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <div className="flex items-center justify-between text-[11px] text-text-muted">
        <span className="inline-flex items-center gap-1.5">
          <FileTypeIcon icon={classifyBodyType(body.type)} size={14} className="shrink-0" />
          Raw body
        </span>
        <span className="font-mono uppercase">{body.type}</span>
      </div>
      <div className="min-h-[180px] flex-1 overflow-hidden rounded-md border border-border-subtle bg-surface-0 focus-within:border-accent">
        <CodeEditor
          value={body.raw}
          onChange={updateRaw}
          language={rawLanguage(body.type)}
          ariaLabel="Request body"
          placeholder={rawPlaceholder(body.type)}
          className="h-full"
        />
      </div>
    </div>
  )
}
