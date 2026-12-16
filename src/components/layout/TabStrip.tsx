import { useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Plus, X } from 'lucide-react'
import { classifyPath, type FileIconId } from '@/lib/fileIcons'
import { FileTypeIcon } from '@/components/ui/FileTypeIcon'
import { methodTextClasses } from '@/components/ui/methodStyles'
import { addScratchTab, activateTab, closeTab } from '@/stores/tabSession'
import { useTabsStore, type RequestTab } from '@/stores/tabsStore'
import { ConfirmDialog } from '@/components/workspace/ConfirmDialog'

function tabIcon(tab: RequestTab): FileIconId {
  return tab.path ? classifyPath(tab.path) : 'request'
}

export function TabStrip() {
  const tabs = useTabsStore((state) => state.tabs)
  const activeTabId = useTabsStore((state) => state.activeTabId)
  const [pendingClose, setPendingClose] = useState<RequestTab | null>(null)

  function requestClose(tab: RequestTab): void {
    if (tab.dirty) {
      setPendingClose(tab)
      return
    }

    closeTab(tab.id)
  }

  function handleTabKeyDown(event: ReactKeyboardEvent<HTMLDivElement>, tab: RequestTab): void {
    if (event.target !== event.currentTarget) {
      return
    }

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      activateTab(tab.id)
    }
  }

  return (
    <div className="flex h-10 shrink-0 items-center border-b border-border-subtle bg-surface-1">
      <div
        role="tablist"
        aria-label="Open request tabs"
        className="flex h-full min-w-0 flex-1 items-stretch overflow-x-auto"
      >
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId

          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={isActive}
              aria-label={tab.name}
              title={tab.path ?? 'Scratch request'}
              tabIndex={isActive ? 0 : -1}
              onClick={() => activateTab(tab.id)}
              onKeyDown={(event) => handleTabKeyDown(event, tab)}
              className={`group relative flex h-full min-w-32 max-w-56 items-center gap-1.5 border-r border-border-subtle pl-3 pr-1.5 text-xs outline-none transition-colors after:absolute after:inset-x-0 after:top-0 after:h-0.5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${
                isActive
                  ? 'bg-surface-0 text-text-primary after:bg-accent'
                  : 'bg-surface-1 text-text-muted after:bg-transparent hover:bg-surface-2/60 hover:text-text-primary'
              }`}
            >
              <FileTypeIcon icon={tabIcon(tab)} size={14} className="shrink-0" />
              <span
                className={`font-mono text-[10px] font-semibold ${methodTextClasses[tab.draft.method]}`}
              >
                {tab.draft.method}
              </span>
              <span className="min-w-0 flex-1 truncate">{tab.name}</span>

              {tab.dirty && (
                <>
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-accent"
                    title="Unsaved changes"
                    aria-hidden="true"
                  />
                  <span className="sr-only">Unsaved changes</span>
                </>
              )}

              <button
                type="button"
                aria-label={`Close ${tab.name}`}
                title="Close tab"
                onClick={(event) => {
                  event.stopPropagation()
                  requestClose(tab)
                }}
                className="grid size-6 shrink-0 place-items-center rounded text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </div>
          )
        })}

        <div className="flex items-center px-1.5">
          <button
            type="button"
            aria-label="New request tab"
            title="New request tab"
            onClick={() => addScratchTab()}
            className="grid size-7 place-items-center rounded text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <Plus className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="hidden shrink-0 items-center gap-2 px-3 text-[10px] text-text-muted sm:flex">
        <span>
          {tabs.length} {tabs.length === 1 ? 'tab' : 'tabs'}
        </span>
        <span className="text-border-subtle">•</span>
        <span>Ctrl+S to save</span>
      </div>

      <ConfirmDialog
        open={pendingClose !== null}
        tone="danger"
        title="Close dirty tab?"
        description={
          pendingClose
            ? `"${pendingClose.name}" has unsaved changes. Closing it discards them.`
            : ''
        }
        confirmLabel="Close tab"
        onConfirm={async () => {
          if (pendingClose) {
            closeTab(pendingClose.id)
          }
          setPendingClose(null)
        }}
        onCancel={() => setPendingClose(null)}
      />
    </div>
  )
}
