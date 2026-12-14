import { FlaskConical, FolderOpen, Lock, Variable } from 'lucide-react'
import { useRequestStore } from '@/stores/requestStore'
import { panelHeadingClassName } from '@/components/ui/formStyles'

export function Sidebar() {
  const method = useRequestStore((state) => state.draft.method)
  const dirty = useRequestStore((state) => state.dirty)

  return (
    <aside className="flex h-full min-h-0 flex-col border-r border-border-subtle bg-surface-1">
      <div className="flex h-12 shrink-0 items-center gap-2.5 border-b border-border-subtle px-3.5">
        <div className="grid size-7 place-items-center rounded-md border border-accent/30 bg-accent/10">
          <FlaskConical className="size-4 text-accent" aria-hidden="true" />
        </div>
        <span className="text-sm font-semibold tracking-tight text-text-primary">FerroAPI</span>
        <span className="ml-auto rounded border border-border-subtle bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-text-muted">
          Phase 1
        </span>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-3">
        <section aria-labelledby="workspace-heading" className="flex flex-col gap-2">
          <h2 id="workspace-heading" className={panelHeadingClassName}>
            Workspace
          </h2>
          <div className="rounded-md border border-dashed border-border-subtle bg-surface-0/50 p-3">
            <div className="flex items-center gap-2">
              <FolderOpen className="size-4 shrink-0 text-text-muted" aria-hidden="true" />
              <p className="truncate text-xs font-medium text-text-primary">No workspace open</p>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-text-muted">
              Open a workspace in Phase 2 to browse, save and version your requests as plain JSON
              files.
            </p>
            <button
              type="button"
              disabled
              title="Workspace support arrives in Phase 2"
              className="mt-3 inline-flex h-7 w-full items-center justify-center gap-1.5 rounded border border-border-subtle bg-surface-2 px-2 text-[11px] font-medium text-text-muted opacity-70"
            >
              <Lock className="size-3" aria-hidden="true" />
              Open workspace
            </button>
          </div>
        </section>

        <section aria-labelledby="environment-heading" className="mt-5 flex flex-col gap-2">
          <h2 id="environment-heading" className={panelHeadingClassName}>
            Environment
          </h2>
          <div className="rounded-md border border-border-subtle bg-surface-0/50 p-3">
            <div className="flex items-center gap-2">
              <Variable className="size-4 shrink-0 text-text-muted" aria-hidden="true" />
              <p className="truncate text-xs font-medium text-text-primary">No environment</p>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-text-muted">
              Environments and {'{{variable}}'} previews arrive in Phase 3.
            </p>
          </div>
        </section>

        <section aria-labelledby="draft-heading" className="mt-5 flex flex-col gap-2">
          <h2 id="draft-heading" className={panelHeadingClassName}>
            Current draft
          </h2>
          <div className="rounded-md border border-border-subtle bg-surface-0/50 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-xs font-medium text-text-primary">Untitled</span>
              <span className="rounded border border-border-subtle bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-text-muted">
                {method}
              </span>
            </div>
            <p className="mt-1.5 text-[11px] text-text-muted">
              {dirty ? 'Unsaved changes in memory' : 'No changes yet'}
            </p>
          </div>
        </section>
      </div>

      <div className="shrink-0 border-t border-border-subtle px-3.5 py-2.5 text-[10px] leading-relaxed text-text-muted">
        Offline by design · Git-friendly by default
      </div>
    </aside>
  )
}
