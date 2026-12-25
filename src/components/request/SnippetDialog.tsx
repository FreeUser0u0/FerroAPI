import { useEffect, useId, useState } from 'react'
import {
  AlertTriangle,
  Code2,
  Copy,
  LoaderCircle,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  X,
} from 'lucide-react'
import type { SnippetLanguage, SnippetResult } from '@/types'
import { generateSnippet } from '@/lib/tauri/codegen'
import { IpcError } from '@/lib/tauri/client'
import { copyToClipboard } from '@/lib/clipboard'
import { useModalGuard } from '@/hooks/useModalGuard'
import { useRequestStore } from '@/stores/requestStore'
import { Modal } from '@/components/ui/Modal'
import { CodeEditor, type CodeLanguage } from './CodeEditor'

interface SnippetDialogProps {
  onClose: () => void
}

const LANGUAGES: Array<{ id: SnippetLanguage; label: string }> = [
  { id: 'curl', label: 'cURL' },
  { id: 'python', label: 'Python' },
  { id: 'javascript', label: 'JavaScript' },
]

const EDITOR_LANGUAGES: Record<SnippetLanguage, CodeLanguage> = {
  curl: 'shell',
  python: 'python',
  javascript: 'javascript',
}

function describeError(error: unknown): string {
  if (error instanceof IpcError) {
    return error.detail
      ? `${error.code}: ${error.message} (${error.detail})`
      : `${error.code}: ${error.message}`
  }

  return error instanceof Error ? error.message : 'Could not generate the snippet'
}

export function SnippetDialog({ onClose }: SnippetDialogProps) {
  const titleId = useId()
  useModalGuard(true)

  const draft = useRequestStore((state) => state.draft)
  const [language, setLanguage] = useState<SnippetLanguage>('curl')
  const [redactSecrets, setRedactSecrets] = useState(true)
  const [result, setResult] = useState<SnippetResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)

  useEffect(() => {
    let cancelled = false

    // Always generate from the live draft so a scratch-tab URL is never missed
    // between opening the dialog and the effect running.
    const request = useRequestStore.getState().draft

    generateSnippet({
      request,
      language,
      redactSecrets,
    })
      .then((next) => {
        if (!cancelled) {
          setResult(next)
          setError(null)
          setLoading(false)
        }
      })
      .catch((generateError: unknown) => {
        if (!cancelled) {
          setResult(null)
          setError(describeError(generateError))
          setLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [draft, language, redactSecrets, reloadToken])

  function regenerate(): void {
    setLoading(true)
    setError(null)
    setReloadToken((token) => token + 1)
  }

  function selectLanguage(next: SnippetLanguage): void {
    if (next === language) {
      return
    }

    setLoading(true)
    setError(null)
    setLanguage(next)
  }

  function toggleRedaction(next: boolean): void {
    setLoading(true)
    setError(null)
    setRedactSecrets(next)
  }

  const code = result?.code ?? ''
  const canCopy = !loading && error === null && code.length > 0

  return (
    <Modal open labelledBy={titleId} size="lg" onClose={onClose}>
      <div className="flex max-h-[min(86vh,52rem)] flex-col">
        <header className="flex items-center gap-3 border-b border-border-subtle px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2
              id={titleId}
              className="flex items-center gap-1.5 text-sm font-semibold text-text-primary"
            >
              <Code2 className="size-4 text-accent" aria-hidden="true" />
              Code snippet
            </h2>
            <p className="mt-0.5 text-[11px] text-text-muted">
              The effective request with the active environment applied.
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              aria-label="Regenerate snippet"
              title="Regenerate snippet"
              disabled={loading}
              onClick={regenerate}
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
              aria-label="Close snippet"
              title="Close snippet"
              onClick={onClose}
              className="grid size-7 place-items-center rounded text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle px-4 py-2.5">
          <div role="group" aria-label="Snippet language" className="flex items-center gap-1">
            {LANGUAGES.map((option) => {
              const selected = option.id === language

              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => selectLanguage(option.id)}
                  className={`inline-flex h-7 items-center rounded border px-2.5 text-[11px] font-medium transition-colors ${
                    selected
                      ? 'border-accent/40 bg-accent/10 text-accent'
                      : 'border-border-subtle bg-surface-2 text-text-muted hover:text-text-primary'
                  }`}
                >
                  {option.label}
                </button>
              )
            })}
          </div>

          <label className="ml-auto inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-text-primary">
            <input
              type="checkbox"
              checked={redactSecrets}
              onChange={(event) => toggleRedaction(event.target.checked)}
              className="size-3.5 rounded border-border-subtle bg-surface-0 accent-accent"
            />
            Redact secrets
          </label>

          <button
            type="button"
            disabled={!canCopy}
            onClick={() => void copyToClipboard(code, 'Snippet copied')}
            className="inline-flex h-7 items-center gap-1.5 rounded border border-border-subtle bg-surface-2 px-2.5 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70 disabled:opacity-50"
          >
            <Copy className="size-3" aria-hidden="true" />
            Copy
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-auto p-4">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <span className="rounded border border-accent/30 bg-accent/10 px-2 py-0.5 text-[10px] font-medium text-accent">
              {result?.environment ? `Environment: ${result.environment}` : 'No active environment'}
            </span>

            {redactSecrets ? (
              !loading && result && !result.redacted ? (
                <span className="inline-flex items-center gap-1 rounded border border-border-subtle bg-surface-2 px-2 py-0.5 text-[10px] text-text-muted">
                  <ShieldCheck className="size-3" aria-hidden="true" />
                  Redaction is on — no known secrets or credential-like fields matched
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded border border-border-subtle bg-surface-2 px-2 py-0.5 text-[10px] text-text-muted">
                  <ShieldCheck className="size-3" aria-hidden="true" />
                  Secret values and literal credentials become &lt;REDACTED&gt;
                </span>
              )
            ) : (
              <span className="inline-flex items-center gap-1 rounded border border-status-warning/30 bg-status-warning/10 px-2 py-0.5 text-[10px] text-status-warning">
                <ShieldOff className="size-3" aria-hidden="true" />
                Redaction is off. This snippet can contain real secrets.
              </span>
            )}
          </div>

          {loading && (
            <div className="grid h-52 place-items-center">
              <p role="status" className="inline-flex items-center gap-2 text-xs text-text-muted">
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                Generating {language} snippet…
              </p>
            </div>
          )}

          {!loading && error && (
            <div
              role="alert"
              className="rounded border border-status-danger/30 bg-status-danger/10 p-3"
            >
              <p className="text-xs text-status-danger">{error}</p>
              <button
                type="button"
                onClick={regenerate}
                className="mt-2 inline-flex h-7 items-center rounded border border-border-subtle bg-surface-2 px-2.5 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70"
              >
                Retry
              </button>
            </div>
          )}

          {!loading && !error && result && (
            <>
              {result.missing.length > 0 && (
                <div
                  role="alert"
                  className="mb-3 flex items-start gap-2 rounded border border-status-warning/30 bg-status-warning/10 p-2.5"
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
                      The snippet keeps these {'{{tokens}}'} and cannot be sent as-is.
                    </p>
                  </div>
                </div>
              )}

              <div className="h-[min(56vh,28rem)] overflow-hidden rounded border border-border-subtle">
                <CodeEditor
                  value={code}
                  readOnly
                  language={EDITOR_LANGUAGES[language]}
                  ariaLabel="Generated code snippet"
                  className="h-full"
                />
              </div>
            </>
          )}
        </div>
      </div>
    </Modal>
  )
}
