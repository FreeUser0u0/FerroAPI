import { useEffect, useState } from 'react'
import { LoaderCircle, Lock, RefreshCw, Settings2 } from 'lucide-react'
import { toast } from 'sonner'
import { useEnvironmentStore } from '@/stores/environmentStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { panelHeadingClassName } from '@/components/ui/formStyles'
import { EnvironmentManager } from './EnvironmentManager'

function countLabel(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? '' : 's'}`
}

export function EnvironmentSection() {
  const root = useWorkspaceStore((state) => state.info?.root ?? null)
  const environments = useEnvironmentStore((state) => state.environments)
  const active = useEnvironmentStore((state) => state.active)
  const defaultEnvironment = useEnvironmentStore((state) => state.defaultEnvironment)
  const loading = useEnvironmentStore((state) => state.loading)
  const error = useEnvironmentStore((state) => state.error)
  const refresh = useEnvironmentStore((state) => state.refresh)
  const activate = useEnvironmentStore((state) => state.activate)
  const reset = useEnvironmentStore((state) => state.reset)

  const [activating, setActivating] = useState(false)
  const managerOpen = useUiStore((state) => state.environmentManagerOpen)

  useEffect(() => {
    if (root) {
      void refresh()
      return
    }

    reset()
  }, [root, refresh, reset])

  const activeSummary = active
    ? (environments.find((environment) => environment.name === active) ?? null)
    : null
  const selectDisabled = !root || loading || activating

  async function handleChange(value: string): Promise<void> {
    if (activating) {
      return
    }

    setActivating(true)

    try {
      const succeeded = await activate(value === '' ? null : value)
      if (succeeded) {
        const applied = useEnvironmentStore.getState().active
        toast.success(applied ? `Active environment: ${applied}` : 'Environment cleared')
      }
    } finally {
      setActivating(false)
    }
  }

  return (
    <section aria-labelledby="environment-heading" className="shrink-0">
      <div className="flex items-center justify-between gap-2">
        <h2 id="environment-heading" className={panelHeadingClassName}>
          Environment
        </h2>

        <button
          type="button"
          aria-label="Refresh environments"
          title="Refresh environments"
          disabled={!root || loading}
          onClick={() => void refresh()}
          className="grid size-6 place-items-center rounded-md text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
        >
          {loading ? (
            <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <RefreshCw className="size-3.5" aria-hidden="true" />
          )}
        </button>
      </div>

      <div className="mt-2 flex flex-col gap-1.5">
        <select
          aria-label="Active environment"
          value={active ?? ''}
          disabled={selectDisabled}
          onChange={(event) => void handleChange(event.target.value)}
          className="h-8 w-full rounded-md border border-border-subtle bg-surface-0 px-2.5 text-xs text-text-primary transition-colors hover:border-text-muted/35 focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/20 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {!root ? (
            <option value="">Open a workspace</option>
          ) : (
            <>
              <option value="">No environment</option>
              {environments.map((environment) => (
                <option key={environment.name} value={environment.name}>
                  {environment.name}
                </option>
              ))}
            </>
          )}
        </select>

        {root && loading && (
          <p role="status" className="text-[10px] leading-relaxed text-text-muted">
            Loading environments…
          </p>
        )}

        {root && !loading && error && (
          <p role="alert" className="text-[10px] leading-relaxed text-status-danger">
            {error}
          </p>
        )}

        {activeSummary && (
          <p className="text-[10px] leading-relaxed text-text-muted">
            {countLabel(activeSummary.valueCount, 'variable')} ·{' '}
            {countLabel(activeSummary.secretCount, 'secret')}
          </p>
        )}

        {active && (
          <p className="flex items-center gap-1 text-[10px] leading-relaxed text-text-muted">
            <Lock className="size-3 shrink-0" aria-hidden="true" />
            Secrets are stored outside Git
          </p>
        )}

        {defaultEnvironment && defaultEnvironment !== active && (
          <p className="text-[10px] leading-relaxed text-text-muted">
            Default: {defaultEnvironment}
          </p>
        )}

        {!root && (
          <p className="text-[10px] leading-relaxed text-text-muted">
            Open a workspace to manage environments.
          </p>
        )}

        <button
          type="button"
          disabled={!root}
          onClick={() => useUiStore.getState().openEnvironmentManager()}
          className="mt-1 inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-border-subtle bg-surface-2 px-2 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Settings2 className="size-3.5" aria-hidden="true" />
          Manage environments
        </button>
      </div>

      {managerOpen && root && (
        <EnvironmentManager onClose={() => useUiStore.getState().closeEnvironmentManager()} />
      )}
    </section>
  )
}
