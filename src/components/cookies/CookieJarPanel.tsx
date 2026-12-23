import { useEffect, useId, useRef, useState } from 'react'
import { Cookie, LoaderCircle, RefreshCw, Trash2, X } from 'lucide-react'
import type { CookieEntry } from '@/types'
import { useDialogFocus } from '@/hooks/useDialogFocus'
import { useModalGuard } from '@/hooks/useModalGuard'
import { useCookieStore } from '@/stores/cookieStore'
import { Modal } from '@/components/ui/Modal'
import { ConfirmDialog } from '@/components/workspace/ConfirmDialog'

interface CookieJarPanelProps {
  onClose: () => void
}

/** Always shown instead of the cookie value, even if IPC data were malformed. */
const COOKIE_VALUE_MASK = '********'

function cookieTarget(cookie: CookieEntry): string {
  return `${cookie.domain}${cookie.path}`
}

function formatCookieExpiry(cookie: CookieEntry): string {
  if (cookie.session) {
    return 'Session'
  }

  if (cookie.expiresAt === null) {
    return 'Unknown'
  }

  const date = new Date(cookie.expiresAt)
  if (Number.isNaN(date.getTime())) {
    return 'Unknown'
  }

  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function flagChips(cookie: CookieEntry): string[] {
  const chips: string[] = []
  if (cookie.secure) {
    chips.push('Secure')
  }
  if (cookie.httpOnly) {
    chips.push('HttpOnly')
  }
  return chips
}

export function CookieJarPanel({ onClose }: CookieJarPanelProps) {
  const titleId = useId()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)
  const refreshButtonRef = useRef<HTMLButtonElement | null>(null)
  useModalGuard(true)
  useDialogFocus(containerRef, true, { initialFocusRef: closeButtonRef })

  const cookies = useCookieStore((state) => state.cookies)
  const total = useCookieStore((state) => state.total)
  const loading = useCookieStore((state) => state.loading)
  const error = useCookieStore((state) => state.error)
  const loaded = useCookieStore((state) => state.loaded)

  const [pendingDelete, setPendingDelete] = useState<CookieEntry | null>(null)
  const [clearOpen, setClearOpen] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    void useCookieStore.getState().refresh()
    return () => useCookieStore.getState().reset()
  }, [])

  function focusRefresh(): void {
    requestAnimationFrame(() => refreshButtonRef.current?.focus())
  }

  async function handleDelete(): Promise<void> {
    const cookie = pendingDelete
    if (!cookie) {
      return
    }

    const succeeded = await useCookieStore
      .getState()
      .remove({ domain: cookie.domain, name: cookie.name, path: cookie.path })
    setPendingDelete(null)
    setNotice(succeeded ? `Deleted cookie "${cookie.name}" for ${cookie.domain}.` : null)
    focusRefresh()
  }

  async function handleClear(): Promise<void> {
    const count = total
    const succeeded = await useCookieStore.getState().clear()
    setClearOpen(false)
    setNotice(succeeded ? `Cleared ${count} ${count === 1 ? 'cookie' : 'cookies'}.` : null)
    focusRefresh()
  }

  function cancelDelete(): void {
    setPendingDelete(null)
    focusRefresh()
  }

  function cancelClear(): void {
    setClearOpen(false)
    focusRefresh()
  }

  const countLabel = `${total} ${total === 1 ? 'cookie' : 'cookies'}`
  const initialLoading = loading && !loaded

  return (
    <>
      <Modal
        open
        labelledBy={titleId}
        size="xl"
        onClose={() => {
          if (!pendingDelete && !clearOpen) {
            onClose()
          }
        }}
      >
        <div ref={containerRef} className="outline-none" tabIndex={-1}>
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border-subtle px-4 py-3">
            <div className="min-w-0">
              <h2
                id={titleId}
                className="flex items-center gap-2 text-sm font-semibold text-text-primary"
              >
                <Cookie className="size-4 shrink-0 text-accent" aria-hidden="true" />
                Cookie jar
              </h2>
              <p className="mt-1 max-w-3xl text-[11px] leading-relaxed text-text-muted">
                In-memory cookies captured from response Set-Cookie headers during this session.
                Matching requests send them automatically; values stay masked here.
              </p>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <button
                ref={refreshButtonRef}
                type="button"
                disabled={loading}
                onClick={() => {
                  setNotice(null)
                  void useCookieStore.getState().refresh()
                }}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border-subtle bg-surface-2 px-2.5 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                {loading ? (
                  <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                )}
                Refresh
              </button>

              <button
                type="button"
                disabled={cookies.length === 0 || loading}
                onClick={() => setClearOpen(true)}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-status-danger/40 bg-status-danger/10 px-2.5 text-[11px] font-medium text-status-danger transition-colors hover:bg-status-danger/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
                Clear jar
              </button>

              <button
                ref={closeButtonRef}
                type="button"
                aria-label="Close cookie jar"
                title="Close cookie jar"
                onClick={onClose}
                className="grid size-8 place-items-center rounded-md text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="p-3">
            {notice && (
              <p
                role="status"
                aria-live="polite"
                className="mb-2 rounded-md border border-border-subtle bg-surface-0 px-3 py-2 text-[11px] text-text-muted"
              >
                {notice}
              </p>
            )}

            {error && (
              <div
                role="alert"
                className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-danger/30 bg-status-danger/10 px-3 py-2 text-[11px] text-status-danger"
              >
                <span>{error}</span>
                <button
                  type="button"
                  onClick={() => void useCookieStore.getState().refresh()}
                  className="inline-flex h-7 items-center rounded-md border border-border-subtle bg-surface-2 px-2.5 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                >
                  Retry
                </button>
              </div>
            )}

            {initialLoading && (
              <p
                role="status"
                className="flex items-center gap-2 rounded-md border border-border-subtle bg-surface-0 px-3 py-4 text-xs text-text-muted"
              >
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                Loading cookies…
              </p>
            )}

            {!initialLoading && cookies.length === 0 && !error && (
              <div className="rounded-md border border-dashed border-border-subtle bg-surface-1/40 px-3 py-5">
                <p className="flex items-center gap-2 text-xs font-medium text-text-primary">
                  <Cookie className="size-4 shrink-0 text-text-muted" aria-hidden="true" />
                  No cookies captured yet.
                </p>
                <p className="mt-1 max-w-2xl text-[11px] leading-relaxed text-text-muted">
                  Send a request whose response includes Set-Cookie headers. The jar keeps them in
                  memory for this session and attaches matching cookies to later requests. Nothing
                  is written to disk or Git.
                </p>
              </div>
            )}

            {!initialLoading && cookies.length > 0 && (
              <>
                <div className="mb-1.5 flex items-center justify-between px-1 text-[10px] uppercase tracking-[0.13em] text-text-muted">
                  <span>Source: response Set-Cookie headers</span>
                  <span className="tabular-nums">{countLabel}</span>
                </div>

                <div
                  aria-busy={loading}
                  className="max-h-[calc(100vh-15rem)] overflow-auto rounded-md border border-border-subtle bg-surface-0"
                >
                  <table className="w-full border-collapse text-left text-[11px]">
                    <caption className="sr-only">
                      Captured cookies. Values are masked and never shown.
                    </caption>
                    <thead>
                      <tr className="border-b border-border-subtle bg-surface-1 text-[10px] uppercase tracking-[0.12em] text-text-muted">
                        <th scope="col" className="px-3 py-2 font-medium">
                          Name
                        </th>
                        <th scope="col" className="px-3 py-2 font-medium">
                          Domain
                        </th>
                        <th scope="col" className="px-3 py-2 font-medium">
                          Path
                        </th>
                        <th scope="col" className="px-3 py-2 font-medium">
                          Expires
                        </th>
                        <th scope="col" className="px-3 py-2 font-medium">
                          Flags
                        </th>
                        <th scope="col" className="px-3 py-2 font-medium">
                          Value
                        </th>
                        <th scope="col" className="px-3 py-2 text-right font-medium">
                          Actions
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {cookies.map((cookie) => {
                        const flags = flagChips(cookie)
                        return (
                          <tr
                            key={`${cookie.domain}\u0000${cookie.name}\u0000${cookie.path}`}
                            className="border-b border-border-subtle/60 last:border-b-0 hover:bg-surface-1/60"
                          >
                            <th
                              scope="row"
                              className="max-w-40 truncate px-3 py-2 font-mono text-[11px] font-medium text-text-primary"
                              title={cookie.name}
                            >
                              {cookie.name}
                            </th>
                            <td
                              className="max-w-52 truncate px-3 py-2 font-mono text-text-primary"
                              title={cookie.domain}
                            >
                              {cookie.domain}
                            </td>
                            <td className="px-3 py-2 font-mono text-text-muted">{cookie.path}</td>
                            <td className="whitespace-nowrap px-3 py-2 text-text-muted">
                              {formatCookieExpiry(cookie)}
                            </td>
                            <td className="px-3 py-2">
                              {flags.length > 0 ? (
                                <span className="flex flex-wrap gap-1">
                                  {flags.map((flag) => (
                                    <span
                                      key={flag}
                                      className="inline-flex h-5 items-center rounded border border-border-subtle bg-surface-2 px-1.5 text-[10px] text-text-muted"
                                    >
                                      {flag}
                                    </span>
                                  ))}
                                </span>
                              ) : (
                                <span className="text-text-muted">—</span>
                              )}
                            </td>
                            <td className="px-3 py-2 font-mono text-text-muted">
                              {COOKIE_VALUE_MASK}
                            </td>
                            <td className="px-3 py-2 text-right">
                              <button
                                type="button"
                                aria-label={`Delete cookie ${cookie.name} for ${cookieTarget(cookie)}`}
                                title="Delete cookie"
                                onClick={() => setPendingDelete(cookie)}
                                className="inline-grid size-7 place-items-center rounded-md text-text-muted transition-colors hover:bg-status-danger/10 hover:text-status-danger focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                              >
                                <Trash2 className="size-3.5" aria-hidden="true" />
                              </button>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={pendingDelete !== null}
        tone="danger"
        title="Delete cookie?"
        description={
          pendingDelete
            ? `Remove "${pendingDelete.name}" for ${cookieTarget(pendingDelete)} from the in-memory cookie jar? Later requests will no longer send it. Workspace and Git-tracked files are not changed.`
            : ''
        }
        confirmLabel="Delete cookie"
        onConfirm={handleDelete}
        onCancel={cancelDelete}
      />

      <ConfirmDialog
        open={clearOpen}
        tone="danger"
        title="Clear cookie jar?"
        description={`Remove all ${countLabel} from the in-memory jar? Later requests will no longer send them. Workspace and Git-tracked files are not changed.`}
        confirmLabel="Clear jar"
        onConfirm={handleClear}
        onCancel={cancelClear}
      />
    </>
  )
}
