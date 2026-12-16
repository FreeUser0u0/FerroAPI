import { CircleCheck, CircleExclamationPoint, FolderOpen, LoaderCircle } from 'lucide-react'
import { statusTone, type StatusTone } from '@/lib/format'
import { useRequestStore } from '@/stores/requestStore'
import { useResponseStore } from '@/stores/responseStore'
import { useTabsStore, type RequestTab } from '@/stores/tabsStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'

const STATUS_TEXT_CLASSES: Record<StatusTone, string> = {
  success: 'text-status-success',
  redirect: 'text-status-redirect',
  warning: 'text-status-warning',
  danger: 'text-status-danger',
  neutral: 'text-text-muted',
}

export function StatusBar() {
  const info = useWorkspaceStore((state) => state.info)
  const activeTab = useTabsStore(
    (state) => state.tabs.find((tab) => tab.id === state.activeTabId) ?? null,
  )
  const pathLabel = activeTab?.path ?? 'Scratch request'

  return (
    <footer className="flex h-7 shrink-0 items-center gap-3 border-t border-border-subtle bg-surface-1 px-3 text-[11px] text-text-muted">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="inline-flex min-w-0 max-w-44 shrink-0 items-center gap-1.5">
          <FolderOpen className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate font-medium text-text-primary">
            {info?.name ?? 'No workspace'}
          </span>
        </span>
        <span className="h-3 w-px shrink-0 bg-border-subtle" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate font-mono text-[10px]" title={pathLabel}>
          {pathLabel}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-3">
        <SaveState tab={activeTab} />
        <span className="hidden h-3 w-px bg-border-subtle sm:block" aria-hidden="true" />
        <RequestState />
      </div>

      <span className="hidden shrink-0 font-mono text-[10px] lg:inline">FerroAPI 0.1.0</span>
    </footer>
  )
}

function SaveState({ tab }: { tab: RequestTab | null }) {
  const state = tab?.saving ? 'saving' : tab?.dirty ? 'dirty' : tab?.path ? 'saved' : 'scratch'

  return (
    <span
      className="inline-flex shrink-0 items-center gap-1.5"
      aria-live="polite"
      aria-label="Save state"
    >
      {state === 'saving' && (
        <>
          <LoaderCircle className="size-3 animate-spin text-accent" aria-hidden="true" />
          <span className="text-text-primary">Saving…</span>
        </>
      )}
      {state === 'dirty' && (
        <>
          <span className="size-1.5 rounded-full bg-accent" aria-hidden="true" />
          <span className="text-accent">Unsaved changes</span>
        </>
      )}
      {(state === 'saved' || state === 'scratch') && (
        <>
          <span className="size-1.5 rounded-full bg-status-neutral" aria-hidden="true" />
          <span>{state === 'saved' ? 'Saved' : 'Scratch'}</span>
        </>
      )}
    </span>
  )
}

function RequestState() {
  const sending = useRequestStore((state) => state.sending)
  const loading = useResponseStore((state) => state.loading)
  const error = useResponseStore((state) => state.error)
  const meta = useResponseStore((state) => state.meta)

  return (
    <div
      className="hidden min-w-0 items-center gap-1.5 sm:flex"
      aria-live="polite"
      aria-label="Request state"
    >
      {sending || loading ? (
        <>
          <LoaderCircle className="size-3 shrink-0 animate-spin text-accent" aria-hidden="true" />
          <span className="truncate text-text-primary">Sending request…</span>
        </>
      ) : error ? (
        <>
          <CircleExclamationPoint
            className="size-3 shrink-0 text-status-danger"
            aria-hidden="true"
          />
          <span className="truncate font-mono text-status-danger">{error.code}</span>
        </>
      ) : meta ? (
        <>
          <CircleCheck
            className={`size-3 shrink-0 ${STATUS_TEXT_CLASSES[statusTone(meta.status)]}`}
            aria-hidden="true"
          />
          <span className="truncate font-mono text-text-primary">
            {meta.status} {meta.statusText}
          </span>
        </>
      ) : (
        <>
          <span className="size-1.5 rounded-full bg-status-neutral" aria-hidden="true" />
          <span className="text-text-muted">Ready</span>
        </>
      )}
    </div>
  )
}
