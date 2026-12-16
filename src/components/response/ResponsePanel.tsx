import { useState } from 'react'
import {
  CircleExclamationPoint,
  Copy,
  LoaderCircle,
  RefreshCw,
  Save,
  SendHorizontal,
  Server,
} from 'lucide-react'
import { copyToClipboard } from '@/lib/clipboard'
import { formatHeadersForCopy } from '@/lib/format'
import { useSaveResponse } from '@/hooks/useSaveResponse'
import { useRequestStore } from '@/stores/requestStore'
import { useResponseStore, type ResponseTab } from '@/stores/responseStore'
import { reloadTabPreview } from '@/stores/tabSession'
import { useTabsStore } from '@/stores/tabsStore'
import { HeadersTable } from './HeadersTable'
import { ResponseBody } from './ResponseBody'
import { StatusRow } from './StatusRow'
import { StreamPanel } from './StreamPanel'

const RESPONSE_TABS: ReadonlyArray<{ id: ResponseTab; label: string }> = [
  { id: 'body', label: 'Body' },
  { id: 'headers', label: 'Headers' },
]

const HEADER_ACTION_CLASS =
  'inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-40'

export function ResponsePanel() {
  const meta = useResponseStore((state) => state.meta)
  const loading = useResponseStore((state) => state.loading)
  const error = useResponseStore((state) => state.error)
  const activeTab = useResponseStore((state) => state.activeTab)
  const viewMode = useResponseStore((state) => state.viewMode)
  const bodyEvicted = useResponseStore((state) => state.bodyEvicted)
  const setActiveTab = useResponseStore((state) => state.setActiveTab)
  const setViewMode = useResponseStore((state) => state.setViewMode)
  const transport = useRequestStore((state) => state.draft.transport ?? 'http')
  const activeTabId = useTabsStore((state) => state.activeTabId)
  const { saving, save } = useSaveResponse()

  function handleCopy(): void {
    if (!meta || bodyEvicted) {
      return
    }

    if (activeTab === 'headers') {
      void copyToClipboard(formatHeadersForCopy(meta.headers), 'Response headers copied')
      return
    }

    if (meta.body.kind === 'text') {
      void copyToClipboard(meta.body.preview, 'Response body copied')
    }
  }

  const canCopy =
    meta !== null &&
    (activeTab === 'headers' ||
      (!bodyEvicted && meta.body.kind === 'text' && meta.body.preview !== ''))
  const canSave = meta !== null && meta.body.kind !== 'empty'

  if (transport !== 'http') {
    return <StreamPanel />
  }

  return (
    <section className="flex h-full min-h-0 flex-col bg-surface-1/30" aria-label="Response viewer">
      <header className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-border-subtle bg-surface-1 px-3">
        <div className="flex items-center gap-2 text-text-muted">
          <Server className="size-3.5" aria-hidden="true" />
          <h2 className="text-[11px] font-semibold uppercase tracking-[0.14em]">Response</h2>
        </div>

        {meta && (
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={handleCopy}
              disabled={!canCopy}
              aria-label={activeTab === 'body' ? 'Copy response body' : 'Copy response headers'}
              className={HEADER_ACTION_CLASS}
            >
              <Copy className="size-3.5" aria-hidden="true" />
              Copy
            </button>
            <button
              type="button"
              onClick={() => void save(meta)}
              disabled={!canSave || saving}
              aria-label="Save response body"
              className={HEADER_ACTION_CLASS}
            >
              {saving ? (
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Save className="size-3.5" aria-hidden="true" />
              )}
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        )}
      </header>

      {meta && <StatusRow meta={meta} />}

      {meta && (
        <div
          role="tablist"
          aria-label="Response sections"
          className="flex h-9 shrink-0 items-stretch gap-0.5 border-b border-border-subtle bg-surface-1 px-2"
        >
          {RESPONSE_TABS.map((tab) => {
            const isActive = tab.id === activeTab

            return (
              <button
                key={tab.id}
                id={`response-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={isActive}
                aria-controls={`response-panel-${tab.id}`}
                onClick={() => setActiveTab(tab.id)}
                className={`relative inline-flex items-center gap-1.5 px-3 text-[11px] font-medium uppercase tracking-wide transition-colors after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-t focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${
                  isActive
                    ? 'text-text-primary after:bg-accent'
                    : 'text-text-muted after:bg-transparent hover:text-text-primary'
                }`}
              >
                {tab.label}
                {tab.id === 'headers' && (
                  <span className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-text-muted">
                    {meta.headers.length}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      )}

      <div
        role={meta ? 'tabpanel' : undefined}
        id={meta ? `response-panel-${activeTab}` : undefined}
        aria-labelledby={meta ? `response-tab-${activeTab}` : undefined}
        className="min-h-0 flex-1 overflow-hidden"
      >
        {loading && <LoadingState />}

        {!loading && error && (
          <ErrorState code={error.code} message={error.message} detail={error.detail} />
        )}

        {!loading && !error && !meta && <EmptyState />}

        {!loading &&
          !error &&
          meta &&
          activeTab === 'body' &&
          (bodyEvicted && meta.body.kind === 'text' ? (
            <EvictedPreview tabId={activeTabId} />
          ) : (
            <ResponseBody
              meta={meta}
              viewMode={viewMode}
              onViewModeChange={setViewMode}
              onSave={() => void save(meta)}
              saving={saving}
              onCopy={handleCopy}
            />
          ))}

        {!loading && !error && meta && activeTab === 'headers' && (
          <HeadersTable headers={meta.headers} />
        )}
      </div>
    </section>
  )
}

function LoadingState() {
  return (
    <div className="flex h-full items-center justify-center p-6" role="status">
      <div className="flex max-w-xs flex-col items-center gap-2.5 text-center">
        <LoaderCircle className="size-5 animate-spin text-accent" aria-hidden="true" />
        <div>
          <p className="text-xs font-medium text-text-primary">Sending request…</p>
          <p className="mt-1 text-[11px] leading-relaxed text-text-muted">
            The response will appear here when it arrives.
          </p>
        </div>
      </div>
    </div>
  )
}

interface ErrorStateProps {
  code: string
  message: string
  detail?: string
}

function ErrorState({ code, message, detail }: ErrorStateProps) {
  return (
    <div className="h-full overflow-auto p-4" role="alert">
      <div className="mx-auto max-w-2xl rounded-lg border border-status-danger/30 bg-status-danger/10 p-4">
        <div className="flex items-start gap-3">
          <CircleExclamationPoint
            className="mt-0.5 size-5 shrink-0 text-status-danger"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1">
            <span className="inline-flex rounded border border-status-danger/40 bg-surface-0/60 px-2 py-0.5 font-mono text-[11px] font-semibold text-status-danger">
              {code}
            </span>
            <p className="mt-2 text-sm font-medium text-text-primary">{message}</p>
            {detail && (
              <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border-subtle bg-surface-0/60 p-2.5 font-mono text-[11px] leading-relaxed text-text-muted">
                {detail}
              </pre>
            )}
            <p className="mt-3 border-t border-status-danger/20 pt-2.5 text-[11px] leading-relaxed text-text-muted">
              Check the URL, network connection and request settings, then try again.
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}

function EvictedPreview({ tabId }: { tabId: string }) {
  const [busy, setBusy] = useState(false)

  async function handleReload(): Promise<void> {
    if (busy) {
      return
    }
    setBusy(true)
    try {
      await reloadTabPreview(tabId)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full items-center justify-center p-6 text-center">
      <div className="flex max-w-sm flex-col items-center gap-3">
        <div className="grid size-10 place-items-center rounded-lg border border-border-subtle bg-surface-1">
          <RefreshCw className="size-4 text-text-muted" aria-hidden="true" />
        </div>
        <div>
          <p className="text-xs font-medium text-text-primary">Preview removed to save memory</p>
          <p className="mt-1 text-[11px] leading-relaxed text-text-muted">
            The response is still cached for this request. Reload the preview to inspect it again.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleReload()}
          disabled={busy}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? (
            <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <RefreshCw className="size-3.5" aria-hidden="true" />
          )}
          {busy ? 'Reloading…' : 'Reload preview'}
        </button>
      </div>
    </div>
  )
}

function EmptyState() {
  return (
    <div className="flex h-full items-center justify-center p-6 text-center">
      <div className="flex max-w-xs flex-col items-center gap-3">
        <div className="grid size-10 place-items-center rounded-lg border border-border-subtle bg-surface-1">
          <SendHorizontal className="size-4 text-text-muted" aria-hidden="true" />
        </div>
        <div>
          <p className="text-xs font-medium text-text-primary">No response yet</p>
          <p className="mt-1 text-[11px] leading-relaxed text-text-muted">
            Send a request to see its status, timing, headers and body here.
          </p>
        </div>
        <p className="text-[10px] text-text-muted">
          Press{' '}
          <kbd className="rounded border border-border-subtle bg-surface-1 px-1.5 py-0.5 font-mono text-[10px] text-text-muted">
            Ctrl+Enter
          </kbd>{' '}
          to send
        </p>
      </div>
    </div>
  )
}
