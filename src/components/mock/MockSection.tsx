import { useEffect, useState } from 'react'
import { Activity, LoaderCircle, Play, RefreshCw, Settings2, Square } from 'lucide-react'
import { useMockStore } from '@/stores/mockStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { panelHeadingClassName } from '@/components/ui/formStyles'
import { MockLogDialog } from './MockLogDialog'
import { MockManager } from './MockManager'

export function MockSection() {
  const root = useWorkspaceStore((state) => state.info?.root ?? null)
  const mocks = useMockStore((state) => state.mocks)
  const status = useMockStore((state) => state.status)
  const loading = useMockStore((state) => state.loading)
  const busy = useMockStore((state) => state.busy)
  const error = useMockStore((state) => state.error)
  const refresh = useMockStore((state) => state.refresh)
  const refreshStatus = useMockStore((state) => state.refreshStatus)
  const start = useMockStore((state) => state.start)
  const stop = useMockStore((state) => state.stop)
  const reset = useMockStore((state) => state.reset)

  const [managerOpen, setManagerOpen] = useState(false)
  const [logOpen, setLogOpen] = useState(false)

  useEffect(() => {
    if (root) {
      void refresh()
      return
    }
    reset()
  }, [root, refresh, reset])

  useEffect(() => {
    if (!root) {
      return
    }
    const timer = window.setInterval(() => {
      void refreshStatus()
    }, 2000)
    return () => window.clearInterval(timer)
  }, [root, refreshStatus])

  const enabledCount = mocks.filter((mock) => mock.enabled).length

  return (
    <section aria-labelledby="mock-heading" className="shrink-0">
      <div className="flex items-center justify-between gap-2">
        <h2 id="mock-heading" className={panelHeadingClassName}>
          Mock server
        </h2>

        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Refresh mocks"
            title="Refresh mocks"
            disabled={!root || loading}
            onClick={() => void refresh()}
            className="grid size-6 place-items-center rounded-md text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            {loading ? (
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="size-3.5" aria-hidden="true" />
            )}
          </button>
          <span
            className={`size-1.5 rounded-full ${status.running ? 'bg-status-success' : 'bg-text-muted/50'}`}
            aria-hidden="true"
          />
        </div>
      </div>

      <div className="mt-2 flex flex-col gap-1.5">
        <p className="text-[10px] leading-relaxed text-text-muted">
          {status.running
            ? `Running at http://${status.host}:${status.port}`
            : root
              ? `${mocks.length} ${mocks.length === 1 ? 'route' : 'routes'} · ${enabledCount} enabled`
              : 'Open a workspace to manage mocks.'}
        </p>

        {root && error && (
          <p role="alert" className="text-[10px] leading-relaxed text-status-danger">
            {error}
          </p>
        )}

        {root && (
          <div className="flex gap-1.5">
            {status.running ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void stop()}
                className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-md border border-border-subtle bg-surface-2 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Square className="size-3" aria-hidden="true" />
                Stop server
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => void start()}
                className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-md border border-accent/40 bg-accent/10 text-[11px] font-medium text-accent transition-colors hover:bg-accent/15 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busy ? (
                  <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Play className="size-3.5" aria-hidden="true" />
                )}
                Start server
              </button>
            )}

            <button
              type="button"
              onClick={() => setLogOpen(true)}
              aria-label="Open mock log"
              title="Open mock log"
              className="grid size-8 place-items-center rounded-md border border-border-subtle bg-surface-2 text-text-muted transition-colors hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              <Activity className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        )}

        <button
          type="button"
          disabled={!root}
          onClick={() => setManagerOpen(true)}
          className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-border-subtle bg-surface-2 px-2 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Settings2 className="size-3.5" aria-hidden="true" />
          Manage mocks
        </button>
      </div>

      {managerOpen && root && <MockManager onClose={() => setManagerOpen(false)} />}
      {logOpen && root && <MockLogDialog onClose={() => setLogOpen(false)} />}
    </section>
  )
}
