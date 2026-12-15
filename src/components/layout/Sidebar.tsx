import { useState } from 'react'
import { FlaskConical, Settings } from 'lucide-react'
import { EnvironmentSection } from '@/components/environment/EnvironmentSection'
import { MockSection } from '@/components/mock/MockSection'
import { SettingsDialog } from '@/components/settings/SettingsDialog'
import { WorkspacePanel } from '@/components/workspace/WorkspacePanel'
import { useWorkspaceStore } from '@/stores/workspaceStore'

export function Sidebar() {
  const root = useWorkspaceStore((state) => state.info?.root ?? null)
  const [settingsOpen, setSettingsOpen] = useState(false)

  return (
    <aside className="flex h-full min-h-0 flex-col border-r border-border-subtle bg-surface-1">
      <div className="flex h-12 shrink-0 items-center gap-2.5 border-b border-border-subtle px-3.5">
        <div className="grid size-7 place-items-center rounded-md border border-accent/30 bg-accent/10">
          <FlaskConical className="size-4 text-accent" aria-hidden="true" />
        </div>
        <span className="text-sm font-semibold tracking-tight text-text-primary">FerroAPI</span>
        <span className="ml-auto rounded border border-border-subtle bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-text-muted">
          Phase 4
        </span>
        <button
          type="button"
          aria-label="Open settings"
          title="Settings"
          onClick={() => setSettingsOpen(true)}
          className="grid size-7 place-items-center rounded text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary"
        >
          <Settings className="size-3.5" aria-hidden="true" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
        <WorkspacePanel />
        <EnvironmentSection key={root ?? 'no-workspace'} />
        <MockSection key={`mocks-${root ?? 'no-workspace'}`} />
      </div>

      <div className="shrink-0 border-t border-border-subtle px-3.5 py-2.5 text-[10px] leading-relaxed text-text-muted">
        Offline by design · Git-friendly by default
      </div>

      {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}
    </aside>
  )
}
