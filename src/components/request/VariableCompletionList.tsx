import { Lock, Variable } from 'lucide-react'
import type { CompletionVariable } from '@/lib/templateVariables'
import { useUiStore } from '@/stores/uiStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'

export interface VariableCompletionListProps {
  listId: string
  variables: readonly CompletionVariable[]
  hasVariables: boolean
  query: string
  activeIndex: number
  loading: boolean
  error: string | null
  onSelect: (name: string) => void
  onActiveIndexChange: (index: number) => void
  onDismiss: () => void
}

/**
 * Shared listbox used by plain inputs and the CodeMirror editor. Secret values
 * are replaced by a fixed mask before they ever reach this component.
 */
export function VariableCompletionList({
  listId,
  variables,
  hasVariables,
  query,
  activeIndex,
  loading,
  error,
  onSelect,
  onActiveIndexChange,
  onDismiss,
}: VariableCompletionListProps) {
  const workspaceOpen = useWorkspaceStore((state) => state.info !== null)

  function openEnvironmentManager(): void {
    onDismiss()
    useUiStore.getState().openEnvironmentManager()
  }

  return (
    <div className="overflow-hidden rounded-lg border border-border-subtle bg-surface-2 text-text-primary shadow-2xl">
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-2.5 py-1.5">
        <span className="text-[10px] font-semibold uppercase tracking-[0.13em] text-text-muted">
          Environment variables
        </span>
        {!loading && !error && hasVariables && (
          <span className="text-[10px] tabular-nums text-text-muted">{variables.length}</span>
        )}
      </div>

      {loading && (
        <p role="status" className="px-3 py-3 text-[11px] text-text-muted">
          Loading variables…
        </p>
      )}

      {!loading && error && (
        <p role="alert" className="px-3 py-3 text-[11px] leading-relaxed text-status-danger">
          {error}
        </p>
      )}

      {!loading && !error && variables.length === 0 && (
        <div className="px-3 py-3">
          <p className="text-[11px] leading-relaxed text-text-muted">
            {hasVariables
              ? `No variables match “${query.trim()}”.`
              : 'No variables available. Add one in the Environment manager.'}
          </p>
          {!hasVariables && (
            <>
              <button
                type="button"
                onClick={openEnvironmentManager}
                disabled={!workspaceOpen}
                title={workspaceOpen ? undefined : 'Open a workspace first'}
                className="mt-2 inline-flex h-7 items-center rounded-md border border-border-subtle bg-surface-1 px-2.5 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-1/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                Open Environment manager
              </button>
              {workspaceOpen && (
                <p className="mt-1.5 text-[10px] leading-relaxed text-text-muted">
                  Press Enter to open the Environment manager.
                </p>
              )}
            </>
          )}
        </div>
      )}

      {!loading && !error && variables.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Environment variables"
          className="max-h-56 overflow-y-auto py-1"
        >
          {variables.map((variable, index) => {
            const selected = index === activeIndex

            return (
              <li
                key={variable.name}
                id={`${listId}-option-${index}`}
                role="option"
                aria-selected={selected}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onSelect(variable.name)}
                onMouseEnter={() => onActiveIndexChange(index)}
                className={`flex min-h-8 cursor-pointer items-center gap-2 px-2.5 py-1.5 text-[11px] ${
                  selected
                    ? 'bg-accent/15 text-text-primary'
                    : 'text-text-primary hover:bg-surface-1'
                }`}
              >
                <Variable className="size-3.5 shrink-0 text-accent" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate font-mono">{variable.name}</span>
                {variable.secret && (
                  <>
                    <Lock className="size-3 shrink-0 text-status-warning" aria-hidden="true" />
                    <span className="sr-only">secret</span>
                  </>
                )}
                <span className="max-w-[45%] shrink-0 truncate font-mono text-[10px] text-text-muted">
                  {variable.preview === '' ? '(empty)' : variable.preview}
                </span>
              </li>
            )
          })}
        </ul>
      )}

      {!loading && !error && variables.length > 0 && (
        <p className="border-t border-border-subtle px-2.5 py-1.5 text-[10px] text-text-muted">
          ↑↓ navigate · Enter or Tab insert · Esc close
        </p>
      )}
    </div>
  )
}
