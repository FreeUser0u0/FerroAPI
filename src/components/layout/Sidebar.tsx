import { useState } from 'react'
import { Cookie, History, Settings } from 'lucide-react'
import { EnvironmentSection } from '@/components/environment/EnvironmentSection'
import { MockSection } from '@/components/mock/MockSection'
import { SettingsDialog } from '@/components/settings/SettingsDialog'
import { WorkspacePanel } from '@/components/workspace/WorkspacePanel'
import { useUiStore } from '@/stores/uiStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'

const chromeButtonClassName =
  'grid size-7 shrink-0 place-items-center rounded-md text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent'

export function Sidebar() {
  const root = useWorkspaceStore((state) => state.info?.root ?? null)
  const [settingsOpen, setSettingsOpen] = useState(false)

  return (
    <aside className="flex h-full min-h-0 flex-col border-r border-border-subtle bg-surface-1">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border-subtle px-3">
        <img src="/favicon.svg" alt="" aria-hidden="true" className="size-6 shrink-0 rounded-md" />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold tracking-tight text-text-primary">
          FerroAPI
        </span>
        <button
          type="button"
          aria-label="Request history"
          title="Request history"
          onClick={() => useUiStore.getState().setActivePanel('history')}
          className={chromeButtonClassName}
        >
          <History className="size-3.5" aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label="Cookie jar"
          title="Cookie jar"
          onClick={() => useUiStore.getState().setActivePanel('cookies')}
          className={chromeButtonClassName}
        >
          <Cookie className="size-3.5" aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label="Open settings"
          title="Settings"
          onClick={() => setSettingsOpen(true)}
          className={chromeButtonClassName}
        >
          <Settings className="size-3.5" aria-hidden="true" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3">
        <WorkspacePanel />

        <div className="shrink-0 border-t border-border-subtle pt-4">
          <EnvironmentSection key={root ?? 'no-workspace'} />
        </div>

        <div className="shrink-0 border-t border-border-subtle pt-4">
          <MockSection key={`mocks-${root ?? 'no-workspace'}`} />
        </div>
      </div>

      {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}
    </aside>
  )
}
