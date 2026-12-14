import { CircleExclamationPoint, CircleCheck, FolderOpen, LoaderCircle } from 'lucide-react'
import { statusTone } from '@/lib/format'
import { statusDotClasses } from '@/components/ui/statusStyles'
import { useRequestStore } from '@/stores/requestStore'
import { useResponseStore } from '@/stores/responseStore'
import { useTabsStore } from '@/stores/tabsStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'

export function StatusBar() {
  const info = useWorkspaceStore((state) => state.info)
  const sending = useRequestStore((state) => state.sending)
  const loading = useResponseStore((state) => state.loading)
  const error = useResponseStore((state) => state.error)
  const meta = useResponseStore((state) => state.meta)
  const activeTab = useTabsStore(
    (state) => state.tabs.find((tab) => tab.id === state.activeTabId) ?? null,
  )

  return (
    <footer className="flex h-7 shrink-0 items-center justify-between gap-3 border-t border-border-subtle bg-surface-1 px-3 text-[10px] text-text-muted">
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="inline-flex min-w-0 shrink-0 items-center gap-1.5">
          <FolderOpen className="size-3 shrink-0" aria-hidden="true" />
          <span className="max-w-32 truncate text-text-primary">
            {info?.name ?? 'No workspace'}
          </span>
        </span>
        <span className="h-3 w-px shrink-0 bg-border-subtle" aria-hidden="true" />
        <span className="min-w-0 truncate font-mono" title={activeTab?.path ?? 'Scratch request'}>
          {activeTab?.path ?? 'Scratch request'}
        </span>
      </div>

      <div className="flex min-w-0 items-center gap-3">
        <span
          className="inline-flex shrink-0 items-center gap-1.5"
          aria-live="polite"
          aria-label="Save state"
        >
          {activeTab?.saving ? (
            <>
              <LoaderCircle className="size-3 animate-spin text-accent" aria-hidden="true" />
              <span className="text-text-primary">Saving…</span>
            </>
          ) : activeTab?.dirty ? (
            <>
              <span className="size-1.5 rounded-full bg-accent" aria-hidden="true" />
              <span className="text-accent">Unsaved changes</span>
            </>
          ) : (
            <>
              <span className="size-1.5 rounded-full bg-status-neutral" aria-hidden="true" />
              <span>{activeTab?.path ? 'Saved' : 'Scratch'}</span>
            </>
          )}
        </span>

        <span className="hidden h-3 w-px bg-border-subtle sm:block" aria-hidden="true" />

        <div
          className="hidden min-w-0 items-center gap-1.5 sm:flex"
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
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <span className="font-mono">FerroAPI 0.1.0</span>
        <span className="rounded border border-border-subtle bg-surface-2 px-1.5 py-0.5">
          Phase 2
        </span>
      </div>
    </footer>
  )
}
