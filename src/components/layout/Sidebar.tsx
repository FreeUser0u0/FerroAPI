import { FlaskConical, Variable } from 'lucide-react'
import { WorkspacePanel } from '@/components/workspace/WorkspacePanel'
import { panelHeadingClassName } from '@/components/ui/formStyles'

export function Sidebar() {
  return (
    <aside className="flex h-full min-h-0 flex-col border-r border-border-subtle bg-surface-1">
      <div className="flex h-12 shrink-0 items-center gap-2.5 border-b border-border-subtle px-3.5">
        <div className="grid size-7 place-items-center rounded-md border border-accent/30 bg-accent/10">
          <FlaskConical className="size-4 text-accent" aria-hidden="true" />
        </div>
        <span className="text-sm font-semibold tracking-tight text-text-primary">FerroAPI</span>
        <span className="ml-auto rounded border border-border-subtle bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-text-muted">
          Phase 2
        </span>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 p-3">
        <WorkspacePanel />

        <section aria-labelledby="environment-heading" className="shrink-0">
          <h2 id="environment-heading" className={panelHeadingClassName}>
            Environment
          </h2>
          <div className="mt-2 rounded-md border border-border-subtle bg-surface-0/50 px-3 py-2">
            <div className="flex items-center gap-2">
              <Variable className="size-3.5 shrink-0 text-text-muted" aria-hidden="true" />
              <p className="truncate text-[11px] font-medium text-text-primary">No environment</p>
            </div>
            <p className="mt-1 text-[10px] leading-relaxed text-text-muted">
              Environments and {'{{variable}}'} previews arrive in Phase 3.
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
