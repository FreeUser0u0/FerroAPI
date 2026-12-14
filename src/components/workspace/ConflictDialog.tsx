import { useEffect, useId, useRef, useState } from 'react'
import { LoaderCircle, TriangleAlert } from 'lucide-react'
import { useSaveRequest } from '@/hooks/useSaveRequest'
import { useSaveStore } from '@/stores/saveStore'
import { useTabsStore } from '@/stores/tabsStore'
import { Modal } from '@/components/ui/Modal'

export function ConflictDialog() {
  const conflictTabId = useSaveStore((state) => state.conflictTabId)
  const closeConflict = useSaveStore((state) => state.closeConflict)
  const tab = useTabsStore(
    (state) =>
      (conflictTabId ? state.tabs.find((candidate) => candidate.id === conflictTabId) : null) ??
      null,
  )
  const { reloadConflict, overwriteConflict } = useSaveRequest()
  const [busy, setBusy] = useState(false)
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const titleId = useId()

  useEffect(() => {
    if (conflictTabId) {
      cancelRef.current?.focus()
    }
  }, [conflictTabId])

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true)
    try {
      await action()
    } finally {
      setBusy(false)
    }
  }

  if (!conflictTabId || !tab) {
    return null
  }

  return (
    <Modal
      open
      labelledBy={titleId}
      onClose={() => {
        if (!busy) {
          closeConflict()
        }
      }}
    >
      <div className="flex items-start gap-3 border-b border-border-subtle px-5 py-4">
        <TriangleAlert className="mt-0.5 size-5 shrink-0 text-status-warning" aria-hidden="true" />
        <div>
          <h2 id={titleId} className="text-sm font-semibold text-text-primary">
            File changed on disk
          </h2>
          <p className="mt-1 text-[11px] leading-relaxed text-text-muted">
            &quot;{tab.name}&quot; changed since it was loaded. Reloading discards your edits;
            overwriting replaces the file on disk. Cancel keeps your draft.
          </p>
        </div>
      </div>

      <div className="flex items-center justify-end gap-2 px-5 py-3">
        <button
          ref={cancelRef}
          type="button"
          onClick={closeConflict}
          disabled={busy}
          className="inline-flex h-8 items-center rounded-md border border-border-subtle bg-surface-2 px-3 text-xs font-medium text-text-primary transition-colors hover:bg-surface-2/70 disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => void run(reloadConflict)}
          disabled={busy}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border-subtle bg-surface-1 px-3 text-xs font-medium text-text-primary transition-colors hover:bg-surface-2 disabled:opacity-50"
        >
          {busy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
          Reload
        </button>
        <button
          type="button"
          onClick={() => void run(overwriteConflict)}
          disabled={busy}
          className="inline-flex h-8 items-center rounded-md bg-accent px-3 text-xs font-semibold text-surface-0 transition-colors hover:bg-accent/90 disabled:opacity-50"
        >
          Overwrite
        </button>
      </div>
    </Modal>
  )
}
