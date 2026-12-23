import { useEffect, useId, useRef, useState } from 'react'
import {
  ChevronRight,
  CircleAlert,
  History,
  LoaderCircle,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import type { RequestHistoryEntry } from '@/types'
import { formatDuration, statusTone } from '@/lib/format'
import { formatHistoryTimestamp } from '@/lib/history'
import { useDialogFocus } from '@/hooks/useDialogFocus'
import { useModalGuard } from '@/hooks/useModalGuard'
import { useHistoryStore } from '@/stores/historyStore'
import { useRequestStore } from '@/stores/requestStore'
import { addScratchTab, openRequestPath } from '@/stores/tabSession'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { Modal } from '@/components/ui/Modal'
import { methodTextClasses } from '@/components/ui/methodStyles'
import { statusBadgeClasses, statusDotClasses } from '@/components/ui/statusStyles'
import { ConfirmDialog } from '@/components/workspace/ConfirmDialog'

interface HistoryPanelProps {
  onClose: () => void
}

function headerButtonClassName(extra: string): string {
  return `inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[11px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50 ${extra}`
}

/** Restores only what history stores: method and a redacted URL in a scratch tab. */
function restoreSafeView(entry: RequestHistoryEntry): void {
  addScratchTab()
  const requestStore = useRequestStore.getState()
  requestStore.setMethod(entry.method)
  requestStore.setUrl(entry.url)
  toast.info('Restored a safe view', {
    description: 'History hides query values and credentials, so they were not restored.',
  })
}

function EntryRow({
  entry,
  opening,
  disabled,
  onOpen,
}: {
  entry: RequestHistoryEntry
  opening: boolean
  disabled: boolean
  onOpen: (entry: RequestHistoryEntry) => void
}) {
  const statusLabel =
    entry.status !== null
      ? `${entry.status}${entry.statusText ? ` ${entry.statusText}` : ''}`
      : null
  const tone = entry.status !== null ? statusTone(entry.status) : null
  const duration = entry.durationMs !== null ? formatDuration(entry.durationMs) : 'No timing'
  const requestLabel = entry.requestName
    ? entry.requestPath
      ? `${entry.requestName} · ${entry.requestPath}`
      : entry.requestName
    : entry.requestPath

  return (
    <button
      type="button"
      disabled={disabled}
      aria-busy={opening}
      onClick={() => onOpen(entry)}
      className="flex min-h-11 w-full items-center gap-3 rounded-md border border-transparent px-2.5 py-1.5 text-left transition-colors hover:border-border-subtle hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-wait disabled:opacity-60"
    >
      <span
        className={`w-14 shrink-0 font-mono text-[11px] font-semibold tracking-wide ${methodTextClasses[entry.method]}`}
      >
        {entry.method}
      </span>

      <span className="min-w-0 flex-1">
        <span className="block truncate font-mono text-xs text-text-primary" title={entry.url}>
          {entry.url}
        </span>
        <span className="mt-0.5 block truncate text-[11px] text-text-muted">
          {requestLabel ?? 'Scratch request'}
        </span>
      </span>

      <span className="flex shrink-0 flex-col items-end gap-1">
        {statusLabel && tone ? (
          <span
            className={`inline-flex h-5 items-center gap-1.5 rounded border px-1.5 font-mono text-[10px] tabular-nums ${statusBadgeClasses[tone]}`}
          >
            <span
              className={`size-1.5 rounded-full ${statusDotClasses[tone]}`}
              aria-hidden="true"
            />
            <span className="sr-only">Status </span>
            {statusLabel}
          </span>
        ) : (
          <span className="inline-flex h-5 items-center gap-1 rounded border border-status-danger/30 bg-status-danger/10 px-1.5 font-mono text-[10px] text-status-danger">
            <CircleAlert className="size-3" aria-hidden="true" />
            <span className="sr-only">Failed </span>
            {entry.errorCode ?? 'ERROR'}
          </span>
        )}
        <span className="font-mono text-[10px] tabular-nums text-text-muted">
          {duration} · {formatHistoryTimestamp(entry.timestamp)}
        </span>
      </span>

      <span className="grid size-7 shrink-0 place-items-center text-text-muted">
        {opening ? (
          <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3.5" aria-hidden="true" />
        )}
      </span>
    </button>
  )
}

export function HistoryPanel({ onClose }: HistoryPanelProps) {
  const titleId = useId()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)
  useModalGuard(true)
  useDialogFocus(containerRef, true, { initialFocusRef: closeButtonRef })

  const entries = useHistoryStore((state) => state.entries)
  const loading = useHistoryStore((state) => state.loading)
  const error = useHistoryStore((state) => state.error)
  const persistenceError = useHistoryStore((state) => state.persistenceError)
  const [clearOpen, setClearOpen] = useState(false)
  const [openingId, setOpeningId] = useState<string | null>(null)

  useEffect(() => {
    void useHistoryStore.getState().refresh()
  }, [])

  async function handleOpen(entry: RequestHistoryEntry): Promise<void> {
    if (openingId !== null) {
      return
    }

    const root = useWorkspaceStore.getState().info?.root ?? null
    if (entry.requestPath && root && entry.workspaceRoot === root) {
      setOpeningId(entry.id)
      try {
        const tabId = await openRequestPath(entry.requestPath)
        if (tabId) {
          onClose()
        }
      } finally {
        setOpeningId(null)
      }
      return
    }

    restoreSafeView(entry)
    onClose()
  }

  function finishClear(): void {
    setClearOpen(false)
    requestAnimationFrame(() => closeButtonRef.current?.focus())
  }

  const countLabel = `${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}`

  return (
    <>
      <Modal
        open
        labelledBy={titleId}
        size="xl"
        onClose={() => {
          if (!clearOpen) {
            onClose()
          }
        }}
      >
        <div ref={containerRef} className="outline-none" tabIndex={-1}>
          <div className="flex items-start justify-between gap-3 border-b border-border-subtle px-4 py-3">
            <div className="min-w-0">
              <h2
                id={titleId}
                className="flex items-center gap-2 text-sm font-semibold text-text-primary"
              >
                <History className="size-4 shrink-0 text-accent" aria-hidden="true" />
                Request history
              </h2>
              <p className="mt-1 text-[11px] leading-relaxed text-text-muted">
                Newest first, stored only on this computer. Credentials and query values are hidden.
                Clearing history never changes workspace files in Git.
              </p>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={entries.length === 0 || loading}
                onClick={() => setClearOpen(true)}
                className={headerButtonClassName(
                  'border border-status-danger/40 bg-status-danger/10 text-status-danger hover:bg-status-danger/20',
                )}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
                Clear history
              </button>
              <button
                ref={closeButtonRef}
                type="button"
                aria-label="Close history"
                title="Close history"
                onClick={onClose}
                className="grid size-8 place-items-center rounded-md text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="p-3">
            {persistenceError && (
              <p
                role="alert"
                className="mb-2 rounded-md border border-status-warning/30 bg-status-warning/10 px-3 py-2 text-[11px] text-status-warning"
              >
                {persistenceError}
              </p>
            )}

            {loading && entries.length === 0 && (
              <p
                role="status"
                className="flex items-center gap-2 rounded-md border border-border-subtle bg-surface-0 px-3 py-4 text-xs text-text-muted"
              >
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                Loading request history…
              </p>
            )}

            {!loading && error && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-danger/30 bg-status-danger/10 px-3 py-3 text-[11px] text-status-danger"
              >
                <span className="flex items-center gap-1.5">
                  <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
                  {error}
                </span>
                <button
                  type="button"
                  onClick={() => void useHistoryStore.getState().refresh()}
                  className={headerButtonClassName(
                    'border border-border-subtle bg-surface-2 text-text-primary hover:bg-surface-2/70',
                  )}
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  Retry
                </button>
              </div>
            )}

            {!loading && !error && entries.length === 0 && (
              <div className="rounded-md border border-dashed border-border-subtle bg-surface-1/40 px-3 py-5">
                <p className="flex items-center gap-2 text-xs font-medium text-text-primary">
                  <History className="size-4 shrink-0 text-text-muted" aria-hidden="true" />
                  No history yet. Sent requests will appear here.
                </p>
                <p className="mt-1 text-[11px] leading-relaxed text-text-muted">
                  Press Send in the Request panel and the method, redacted URL, status and timing
                  show up here, newest first.
                </p>
              </div>
            )}

            {!loading && !error && entries.length > 0 && (
              <>
                <div className="mb-1.5 flex items-center justify-between px-1 text-[10px] uppercase tracking-[0.13em] text-text-muted">
                  <span aria-hidden="true">Request</span>
                  <span className="tabular-nums">{countLabel}</span>
                </div>
                <ul
                  aria-label="Request history entries"
                  className="flex max-h-[calc(100vh-14rem)] flex-col gap-0.5 overflow-y-auto pr-0.5"
                >
                  {entries.map((entry) => (
                    <li key={entry.id}>
                      <EntryRow
                        entry={entry}
                        opening={openingId === entry.id}
                        disabled={openingId !== null}
                        onOpen={(selected) => void handleOpen(selected)}
                      />
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={clearOpen}
        tone="danger"
        title="Clear request history?"
        description={`This removes all ${countLabel} from local storage on this computer. Workspace request files in Git are not changed.`}
        confirmLabel="Clear history"
        onConfirm={async () => {
          useHistoryStore.getState().clear()
          finishClear()
        }}
        onCancel={finishClear}
      />
    </>
  )
}
