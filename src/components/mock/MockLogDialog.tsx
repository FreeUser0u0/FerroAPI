import { useEffect, useId } from 'react'
import { CircleCheck, LoaderCircle, RefreshCw, Trash2, X } from 'lucide-react'
import { useMockStore } from '@/stores/mockStore'
import { useModalGuard } from '@/hooks/useModalGuard'
import { Modal } from '@/components/ui/Modal'
import { formatDuration, statusTone } from '@/lib/format'
import { statusDotClasses } from '@/components/ui/statusStyles'

interface MockLogDialogProps {
  onClose: () => void
}

export function MockLogDialog({ onClose }: MockLogDialogProps) {
  const titleId = useId()
  useModalGuard(true)

  const status = useMockStore((state) => state.status)
  const log = useMockStore((state) => state.log)
  const refreshStatus = useMockStore((state) => state.refreshStatus)
  const refreshLog = useMockStore((state) => state.refreshLog)
  const clearLog = useMockStore((state) => state.clearLog)

  useEffect(() => {
    void refreshStatus()
    void refreshLog()
    const timer = window.setInterval(() => {
      void refreshStatus()
      void refreshLog()
    }, 1000)
    return () => window.clearInterval(timer)
  }, [refreshLog, refreshStatus])

  return (
    <Modal open labelledBy={titleId} size="lg" onClose={onClose}>
      <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-5 py-3">
        <div>
          <h2 id={titleId} className="text-sm font-semibold text-text-primary">
            Mock request log
          </h2>
          <p className="mt-0.5 flex items-center gap-1.5 text-[11px] text-text-muted">
            <CircleCheck className="size-3" aria-hidden="true" />
            {status.running
              ? `Listening on ${status.host}:${status.port} · ${status.requestCount} requests`
              : 'Server is stopped. Start it to capture requests again.'}
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void clearLog()}
            aria-label="Clear mock log"
            title="Clear log"
            className="inline-flex h-7 items-center gap-1 rounded border border-border-subtle bg-surface-2 px-2 text-[11px] text-text-muted hover:text-text-primary"
          >
            <Trash2 className="size-3" aria-hidden="true" />
            Clear
          </button>
          <button
            type="button"
            onClick={() => {
              void refreshStatus()
              void refreshLog()
            }}
            aria-label="Refresh mock log"
            title="Refresh"
            className="grid size-7 place-items-center rounded border border-border-subtle bg-surface-2 text-text-muted hover:text-text-primary"
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close mock log"
            className="grid size-7 place-items-center rounded text-text-muted hover:bg-surface-2 hover:text-text-primary"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="max-h-[60vh] min-h-48 overflow-auto">
        {log.length === 0 ? (
          <p className="px-5 py-10 text-center text-[11px] leading-relaxed text-text-muted">
            No requests yet. Point a request at the mock server, then watch the matches here.
          </p>
        ) : (
          <table className="w-full border-collapse text-left text-[11px]">
            <thead className="sticky top-0 bg-surface-1 text-[10px] uppercase tracking-wide text-text-muted">
              <tr className="border-b border-border-subtle">
                <th className="px-4 py-2 font-medium">Time</th>
                <th className="px-2 py-2 font-medium">Method</th>
                <th className="px-2 py-2 font-medium">Path</th>
                <th className="px-2 py-2 font-medium">Status</th>
                <th className="px-2 py-2 font-medium">Duration</th>
                <th className="px-4 py-2 font-medium">Route</th>
              </tr>
            </thead>
            <tbody>
              {log.map((entry) => (
                <tr key={entry.id} className="border-b border-border-subtle/60">
                  <td className="px-4 py-1.5 text-text-muted">
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </td>
                  <td className="px-2 py-1.5 font-mono text-text-primary">{entry.method}</td>
                  <td className="max-w-56 truncate px-2 py-1.5 font-mono text-text-primary">
                    {entry.path}
                  </td>
                  <td className="px-2 py-1.5">
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className={`size-1.5 rounded-full ${statusDotClasses[statusTone(entry.status)]}`}
                        aria-hidden="true"
                      />
                      {entry.status}
                    </span>
                  </td>
                  <td className="px-2 py-1.5 text-text-muted">
                    {formatDuration(entry.durationMs)}
                  </td>
                  <td className="px-4 py-1.5 text-text-muted">
                    {entry.route ?? <span className="italic">no match</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-border-subtle px-5 py-2 text-[10px] text-text-muted">
        <span>{log.length} shown</span>
        <span className="flex items-center gap-1">
          <LoaderCircle className="size-3" aria-hidden="true" />
          Refreshes every second while open
        </span>
      </div>
    </Modal>
  )
}
