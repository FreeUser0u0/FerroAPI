import { CircleExclamationPoint, CircleCheck, FolderOpen, LoaderCircle } from 'lucide-react'
import { statusTone } from '@/lib/format'
import { statusDotClasses } from '@/components/ui/statusStyles'
import { useRequestStore } from '@/stores/requestStore'
import { useResponseStore } from '@/stores/responseStore'

export function StatusBar() {
  const sending = useRequestStore((state) => state.sending)
  const loading = useResponseStore((state) => state.loading)
  const error = useResponseStore((state) => state.error)
  const meta = useResponseStore((state) => state.meta)

  return (
    <footer className="flex h-7 shrink-0 items-center justify-between gap-3 border-t border-border-subtle bg-surface-1 px-3 text-[10px] text-text-muted">
      <div className="flex min-w-0 items-center gap-3">
        <span className="inline-flex items-center gap-1.5">
          <FolderOpen className="size-3" aria-hidden="true" />
          No workspace
        </span>
        <span className="hidden h-3 w-px bg-border-subtle sm:block" aria-hidden="true" />
        <span className="hidden items-center gap-1.5 sm:inline-flex">
          <span className="size-1.5 rounded-full bg-status-neutral" aria-hidden="true" />
          No environment
        </span>
      </div>

      <div
        className="flex min-w-0 items-center gap-1.5"
        aria-live="polite"
        aria-label="Request state"
      >
        {sending || loading ? (
          <>
            <LoaderCircle className="size-3 animate-spin text-accent" aria-hidden="true" />
            <span className="truncate text-text-primary">Sending request…</span>
          </>
        ) : error ? (
          <>
            <CircleExclamationPoint className="size-3 text-status-danger" aria-hidden="true" />
            <span className="truncate font-mono text-status-danger">{error.code}</span>
          </>
        ) : meta ? (
          <>
            <CircleCheck
              className="size-3"
              style={{ color: `var(--color-status-${statusTone(meta.status)})` }}
              aria-hidden="true"
            />
            <span className="truncate font-mono text-text-primary">
              {meta.status} {meta.statusText}
            </span>
            <span
              className={`size-1.5 rounded-full ${statusDotClasses[statusTone(meta.status)]}`}
              aria-hidden="true"
            />
          </>
        ) : (
          <>
            <span className="size-1.5 rounded-full bg-status-neutral" aria-hidden="true" />
            <span className="text-text-muted">Ready</span>
          </>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <span className="font-mono">FerroAPI 0.1.0</span>
        <span className="rounded border border-border-subtle bg-surface-2 px-1.5 py-0.5">
          Phase 1
        </span>
      </div>
    </footer>
  )
}
