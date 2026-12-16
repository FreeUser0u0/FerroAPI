import { Braces, Lock } from 'lucide-react'
import type { KeyValuePair, MultipartField, RequestBody } from '@/types'
import { useRequestStore } from '@/stores/requestStore'
import { CodeEditor, type CodeLanguage } from './CodeEditor'
import { KeyValueEditor } from './KeyValueEditor'

type RawBody = Extract<RequestBody, { type: 'json' | 'text' | 'xml' }>

const BODY_TYPE_OPTIONS: ReadonlyArray<{
  id: RequestBody['type']
  label: string
  disabled?: boolean
}> = [
  { id: 'none', label: 'None' },
  { id: 'json', label: 'JSON' },
  { id: 'text', label: 'Text' },
  { id: 'xml', label: 'XML' },
  { id: 'formUrlEncoded', label: 'Form URL encoded' },
  { id: 'multipart', label: 'Multipart' },
  { id: 'binary', label: 'Binary', disabled: true },
]

function isRawBody(body: RequestBody): body is RawBody {
  return body.type === 'json' || body.type === 'text' || body.type === 'xml'
}

function currentRaw(body: RequestBody): string {
  return isRawBody(body) ? body.raw : ''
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

export function BodyEditor() {
  const body = useRequestStore((state) => state.draft.body)
  const setBody = useRequestStore((state) => state.setBody)

  function selectBodyType(next: RequestBody['type']): void {
    if (next === 'binary' || next === body.type) {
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

    const raw = currentRaw(body)

    if (next === 'json') {
      setBody({ type: 'json', raw })
    } else if (next === 'text') {
      setBody({ type: 'text', raw })
    } else if (next === 'xml') {
      setBody({ type: 'xml', raw })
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
              disabled={option.disabled}
              aria-pressed={isActive}
              title={option.disabled ? 'Binary bodies are not supported yet' : undefined}
              onClick={() => selectBodyType(option.id)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                isActive
                  ? 'border-accent/40 bg-accent/15 text-accent'
                  : 'border-border-subtle bg-surface-1 text-text-muted hover:border-border-subtle hover:text-text-primary'
              } disabled:cursor-not-allowed disabled:opacity-40`}
            >
              {option.disabled && <Lock className="size-3" aria-hidden="true" />}
              {option.label}
            </button>
          )
        })}
      </div>

      <p className="text-[11px] text-text-muted">
        Binary bodies are not supported yet. Multipart bodies send text fields only.
      </p>

      <div className="min-h-0 flex-1">
        {body.type === 'none' && (
          <div className="flex h-full items-center justify-center rounded-md border border-dashed border-border-subtle bg-surface-1/30 p-6 text-center">
            <div>
              <p className="text-xs font-medium text-text-primary">This request has no body</p>
              <p className="mt-1 text-[11px] text-text-muted">
                Choose a body type above to start editing a payload.
              </p>
            </div>
          </div>
        )}

        {isRawBody(body) && <RawBodyEditor body={body} onChange={setBody} />}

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
          <div className="h-full overflow-auto pr-1">
            <div className="mb-3 rounded-md border border-border-subtle bg-surface-1/40 px-3 py-2 text-[11px] text-text-muted">
              Multipart bodies send text fields only. File parts are not supported yet.
            </div>
            <KeyValueEditor
              rows={body.fields}
              onChange={(rows) =>
                setBody({
                  type: 'multipart',
                  fields: rows.map((row) => ({ ...row, kind: 'text' })),
                })
              }
              ariaLabel="Multipart field"
              addLabel="Add text field"
              emptyMessage="No multipart fields yet. Add a text field to build a multipart body."
            />
          </div>
        )}

        {body.type === 'binary' && (
          <div className="flex h-full items-center justify-center rounded-md border border-dashed border-border-subtle bg-surface-1/30 p-6 text-center">
            <div>
              <Lock className="mx-auto size-5 text-text-muted" aria-hidden="true" />
              <p className="mt-2 text-xs font-medium text-text-primary">
                Binary bodies are not supported yet
              </p>
              <p className="mt-1 text-[11px] text-text-muted">
                Use a raw JSON, text or XML body instead.
              </p>
            </div>
          </div>
        )}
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
          <Braces className="size-3" aria-hidden="true" />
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
