import { Plus } from 'lucide-react'
import { methodTextClasses } from '@/components/ui/methodStyles'
import { useRequestStore } from '@/stores/requestStore'
import { useUiStore } from '@/stores/uiStore'

const REQUEST_TABS = [{ id: 'untitled-1', title: 'Untitled' }] as const

export function TabStrip() {
  const activeTabId = useUiStore((state) => state.activeTabId)
  const setActiveTabId = useUiStore((state) => state.setActiveTabId)
  const method = useRequestStore((state) => state.draft.method)
  const dirty = useRequestStore((state) => state.dirty)

  return (
    <div className="flex h-10 shrink-0 items-center border-b border-border-subtle bg-surface-1">
      <div
        role="tablist"
        aria-label="Open request tabs"
        className="flex h-full min-w-0 flex-1 items-stretch"
      >
        {REQUEST_TABS.map((tab) => {
          const isActive = tab.id === activeTabId

          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => setActiveTabId(tab.id)}
              className={`relative flex h-full min-w-36 max-w-56 items-center gap-2 border-r border-border-subtle px-3 text-xs transition-colors after:absolute after:inset-x-0 after:top-0 after:h-0.5 ${
                isActive
                  ? 'bg-surface-0 text-text-primary after:bg-accent'
                  : 'bg-surface-1 text-text-muted after:bg-transparent hover:bg-surface-2/60 hover:text-text-primary'
              }`}
            >
              <span className={`font-mono text-[10px] font-semibold ${methodTextClasses[method]}`}>
                {method}
              </span>
              <span className="truncate">{tab.title}</span>
              {dirty && (
                <>
                  <span
                    className="ml-auto size-1.5 shrink-0 rounded-full bg-accent"
                    title="Unsaved changes"
                    aria-hidden="true"
                  />
                  <span className="sr-only">Unsaved changes</span>
                </>
              )}
            </button>
          )
        })}

        <div className="flex items-center px-1.5">
          <button
            type="button"
            disabled
            title="More tabs arrive in Phase 2"
            aria-label="New request tab (Phase 2)"
            className="grid size-7 place-items-center rounded text-text-muted opacity-50"
          >
            <Plus className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="hidden shrink-0 items-center gap-2 px-3 text-[10px] text-text-muted sm:flex">
        <span>Draft</span>
        <span className="text-border-subtle">•</span>
        <span>Phase 1 preview</span>
      </div>
    </div>
  )
}
