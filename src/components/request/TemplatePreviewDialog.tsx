import { useEffect, useId, useState, type ReactNode } from 'react'
import { AlertTriangle, Copy, LoaderCircle, Lock, RefreshCw, ShieldCheck, X } from 'lucide-react'
import type { AuthConfig, KeyValuePair, RequestBody, TemplateResult } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { resolveTemplate } from '@/lib/tauri/environment'
import { copyToClipboard } from '@/lib/clipboard'
import { useModalGuard } from '@/hooks/useModalGuard'
import { useRequestStore } from '@/stores/requestStore'
import { Modal } from '@/components/ui/Modal'
import { panelHeadingClassName } from '@/components/ui/formStyles'

interface TemplatePreviewDialogProps {
  onClose: () => void
}

function describeError(error: unknown): string {
  if (error instanceof IpcError) {
    return error.detail
      ? `${error.code}: ${error.message} (${error.detail})`
      : `${error.code}: ${error.message}`
  }

  return error instanceof Error ? error.message : 'Could not resolve the request'
}

function enabledRows<T extends KeyValuePair>(rows: readonly T[]): T[] {
  return rows.filter((row) => row.enabled)
}

function PairList({ rows, empty }: { rows: readonly KeyValuePair[]; empty: string }) {
  const enabled = enabledRows(rows)

  if (enabled.length === 0) {
    return <p className="text-[11px] text-text-muted">{empty}</p>
  }

  return (
    <ul className="flex flex-col gap-1">
      {enabled.map((row, index) => (
        <li
          key={`${row.key}-${index}`}
          className="flex items-start gap-2 rounded border border-border-subtle bg-surface-0 px-2 py-1 font-mono text-[11px]"
        >
          <span className="shrink-0 text-text-muted">{row.key}</span>
          <span className="text-text-muted">:</span>
          <span className="min-w-0 break-all text-text-primary">{row.value}</span>
        </li>
      ))}
    </ul>
  )
}

function AuthDetails({ auth }: { auth: AuthConfig }) {
  switch (auth.type) {
    case 'none':
      return <p className="text-[11px] text-text-muted">No auth</p>
    case 'bearer':
      return (
        <p className="break-all font-mono text-[11px] text-text-primary">
          Authorization: Bearer {auth.token}
        </p>
      )
    case 'basic':
      return (
        <div className="flex flex-col gap-1 font-mono text-[11px] text-text-primary">
          <p className="break-all">Username: {auth.username}</p>
          <p className="break-all">Password: {auth.password}</p>
        </div>
      )
    case 'apiKey':
      return (
        <p className="break-all font-mono text-[11px] text-text-primary">
          {auth.key} ({auth.in === 'query' ? 'query parameter' : 'header'}): {auth.value}
        </p>
      )
  }
}

function BodyPreview({ body }: { body: RequestBody }) {
  switch (body.type) {
    case 'none':
      return <p className="text-[11px] text-text-muted">No body</p>
    case 'json':
    case 'text':
    case 'xml':
      return (
        <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-words rounded border border-border-subtle bg-surface-0 p-2 font-mono text-[11px] text-text-primary">
          {body.raw || '(empty)'}
        </pre>
      )
    case 'graphql':
      return (
        <div className="flex flex-col gap-2">
          <div>
            <p className="mb-1 font-mono text-[10px] uppercase tracking-wide text-text-muted">
              Query
            </p>
            <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-words rounded border border-border-subtle bg-surface-0 p-2 font-mono text-[11px] text-text-primary">
              {body.query || '(empty)'}
            </pre>
          </div>
          {body.variables.trim() !== '' && (
            <div>
              <p className="mb-1 font-mono text-[10px] uppercase tracking-wide text-text-muted">
                Variables
              </p>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded border border-border-subtle bg-surface-0 p-2 font-mono text-[11px] text-text-primary">
                {body.variables}
              </pre>
            </div>
          )}
          {(body.operationName ?? '').trim() !== '' && (
            <p className="break-all font-mono text-[11px] text-text-primary">
              Operation name: {body.operationName}
            </p>
          )}
        </div>
      )
    case 'formUrlEncoded':
      return <PairList rows={body.fields} empty="No enabled form fields." />
    case 'multipart': {
      const fields = enabledRows(body.fields)
      if (fields.length === 0) {
        return <p className="text-[11px] text-text-muted">No enabled multipart fields.</p>
      }

      return (
        <ul className="flex flex-col gap-1">
          {fields.map((field, index) => (
            <li
              key={`${field.key}-${index}`}
              className="flex items-start gap-2 rounded border border-border-subtle bg-surface-0 px-2 py-1 font-mono text-[11px]"
            >
              <span className="shrink-0 text-text-muted">{field.key}</span>
              <span className="text-text-muted">:</span>
              <span className="min-w-0 break-all text-text-primary">
                {field.kind === 'file' ? `(file) ${field.filePath ?? ''}` : field.value}
              </span>
            </li>
          ))}
        </ul>
      )
    }
    case 'binary':
      return (
        <p className="break-all font-mono text-[11px] text-text-primary">
          Binary file: {body.filePath}
        </p>
      )
  }
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className={panelHeadingClassName}>{title}</h3>
      {children}
    </section>
  )
}

export function TemplatePreviewDialog({ onClose }: TemplatePreviewDialogProps) {
  const titleId = useId()
  useModalGuard(true)

  const draft = useRequestStore((state) => state.draft)
  const [result, setResult] = useState<TemplateResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)

  useEffect(() => {
    let cancelled = false

    resolveTemplate(draft)
      .then((next) => {
        if (!cancelled) {
          setResult(next)
          setError(null)
          setLoading(false)
        }
      })
      .catch((resolveError: unknown) => {
        if (!cancelled) {
          setResult(null)
          setError(describeError(resolveError))
          setLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [draft, reloadToken])

  const resolved = result?.request ?? null

  function refreshPreview(): void {
    setLoading(true)
    setError(null)
    setReloadToken((token) => token + 1)
  }

  return (
    <Modal open labelledBy={titleId} size="lg" onClose={onClose}>
      <div className="flex max-h-[min(86vh,52rem)] flex-col">
        <header className="flex items-center gap-3 border-b border-border-subtle px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-sm font-semibold text-text-primary">
              Resolved request preview
            </h2>
            <p className="mt-0.5 text-[11px] text-text-muted">
              Read-only copy with the active environment applied. Your draft is unchanged.
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              aria-label="Refresh preview"
              title="Refresh preview"
              disabled={loading}
              onClick={refreshPreview}
              className="grid size-7 place-items-center rounded text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary disabled:opacity-50"
            >
              {loading ? (
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="size-3.5" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              aria-label="Close preview"
              title="Close preview"
              onClick={onClose}
              className="grid size-7 place-items-center rounded text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-auto p-4">
          {loading && (
            <p role="status" className="inline-flex items-center gap-2 text-xs text-text-muted">
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              Resolving environment variables…
            </p>
          )}

          {!loading && error && (
            <div
              role="alert"
              className="rounded border border-status-danger/30 bg-status-danger/10 p-3"
            >
              <p className="text-xs text-status-danger">{error}</p>
              <button
                type="button"
                onClick={refreshPreview}
                className="mt-2 inline-flex h-7 items-center rounded border border-border-subtle bg-surface-2 px-2.5 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70"
              >
                Retry
              </button>
            </div>
          )}

          {!loading && !error && result && resolved && (
            <div className="flex flex-col gap-5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded border border-accent/30 bg-accent/10 px-2 py-0.5 text-[10px] font-medium text-accent">
                  {result.environment
                    ? `Environment: ${result.environment}`
                    : 'No active environment'}
                </span>
                <span className="inline-flex items-center gap-1 rounded border border-border-subtle bg-surface-2 px-2 py-0.5 text-[10px] text-text-muted">
                  <ShieldCheck className="size-3" aria-hidden="true" />
                  Environment secrets are masked as ********
                </span>
              </div>

              {result.used.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-text-muted">Used:</span>
                  {result.used.map((variable) => (
                    <span
                      key={variable.name}
                      className="inline-flex items-center gap-1 rounded border border-border-subtle bg-surface-1 px-1.5 py-0.5 font-mono text-[10px] text-text-primary"
                    >
                      {variable.secret && (
                        <Lock className="size-2.5 text-accent" aria-hidden="true" />
                      )}
                      {variable.name}
                      {variable.secret && <span className="sr-only"> (secret)</span>}
                    </span>
                  ))}
                </div>
              )}

              {result.missing.length > 0 && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded border border-status-warning/30 bg-status-warning/10 p-2.5"
                >
                  <AlertTriangle
                    className="mt-0.5 size-3.5 shrink-0 text-status-warning"
                    aria-hidden="true"
                  />
                  <div>
                    <p className="text-[11px] font-medium text-status-warning">
                      Missing environment variables
                    </p>
                    <p className="mt-0.5 break-words font-mono text-[11px] text-text-primary">
                      {result.missing.join(', ')}
                    </p>
                    <p className="mt-0.5 text-[10px] text-text-muted">
                      These tokens stay in the request and would block sending.
                    </p>
                  </div>
                </div>
              )}

              <Section title="Request">
                <div className="flex items-start gap-2 rounded border border-border-subtle bg-surface-0 px-2 py-1.5">
                  <span className="shrink-0 font-mono text-[11px] font-semibold text-accent">
                    {resolved.method}
                  </span>
                  <span className="min-w-0 break-all font-mono text-[11px] text-text-primary">
                    {resolved.url}
                  </span>
                  <button
                    type="button"
                    aria-label="Copy resolved URL"
                    title="Copy resolved URL"
                    onClick={() => void copyToClipboard(resolved.url, 'URL copied')}
                    className="ml-auto grid size-6 shrink-0 place-items-center rounded text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary"
                  >
                    <Copy className="size-3" aria-hidden="true" />
                  </button>
                </div>
              </Section>

              <Section title="Query parameters">
                <PairList rows={resolved.params} empty="No enabled query parameters." />
              </Section>

              <Section title="Headers">
                <PairList rows={resolved.headers} empty="No enabled headers." />
              </Section>

              <Section title="Auth">
                <div className="rounded border border-border-subtle bg-surface-0 px-2 py-1.5">
                  <AuthDetails auth={resolved.auth} />
                </div>
              </Section>

              <Section title="Body">
                <BodyPreview body={resolved.body} />
              </Section>
            </div>
          )}
        </div>
      </div>
    </Modal>
  )
}
