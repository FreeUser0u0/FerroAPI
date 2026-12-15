import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { LoaderCircle, Plus, RefreshCw, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import type { EnvironmentSummary, EnvironmentValue, LoadedEnvironment } from '@/types'
import {
  createEnvironment,
  deleteEnvironment,
  loadEnvironment,
  saveEnvironment,
} from '@/lib/tauri/environment'
import { IpcError } from '@/lib/tauri/client'
import { findInvalidEnvironmentKey, validateEnvironmentName } from '@/lib/environment'
import { useModalGuard } from '@/hooks/useModalGuard'
import { useEnvironmentStore } from '@/stores/environmentStore'
import { ConfirmDialog } from '@/components/workspace/ConfirmDialog'
import { NameDialog } from '@/components/workspace/NameDialog'
import { Modal } from '@/components/ui/Modal'
import { EnvironmentValueEditor } from './EnvironmentValueEditor'

interface EnvironmentManagerProps {
  onClose: () => void
}

function cloneValues(values: readonly EnvironmentValue[]): EnvironmentValue[] {
  return values.map((value) => ({ ...value }))
}

function countLabel(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? '' : 's'}`
}

function summaryLabel(summary: EnvironmentSummary): string {
  return `${countLabel(summary.valueCount, 'var')} · ${countLabel(summary.secretCount, 'secret')}`
}

function describeError(error: unknown, fallback: string): string {
  if (error instanceof IpcError) {
    return `${error.code}: ${error.message}`
  }

  return error instanceof Error ? error.message : fallback
}

function reportError(error: unknown, fallback: string): void {
  if (error instanceof IpcError) {
    toast.error(`${error.code}: ${error.message}`, {
      ...(error.detail ? { description: error.detail } : {}),
    })
    return
  }

  toast.error(fallback)
}

function invalidKeyMessage(invalid: { section: 'public' | 'secret'; index: number }): string {
  const section = invalid.section === 'public' ? 'Public variable' : 'Secret variable'
  return `${section} ${invalid.index + 1}: use a letter or _ first, then letters, digits, _, . or - (max 64).`
}

/**
 * Environment manager dialog. It owns the loaded editor state; the store only
 * tracks the list and the active selection.
 */
export function EnvironmentManager({ onClose }: EnvironmentManagerProps) {
  const titleId = useId()
  useModalGuard(true)

  const environments = useEnvironmentStore((state) => state.environments)
  const active = useEnvironmentStore((state) => state.active)
  const defaultEnvironment = useEnvironmentStore((state) => state.defaultEnvironment)
  const refreshList = useEnvironmentStore((state) => state.refresh)
  const activate = useEnvironmentStore((state) => state.activate)

  const [loaded, setLoaded] = useState<LoadedEnvironment | null>(null)
  const [values, setValues] = useState<EnvironmentValue[]>([])
  const [secrets, setSecrets] = useState<EnvironmentValue[]>([])
  const [initializing, setInitializing] = useState(true)
  const [loadingName, setLoadingName] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [activating, setActivating] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null)

  const invalidKey = useMemo(() => findInvalidEnvironmentKey(values, secrets), [values, secrets])

  const dirty =
    loaded !== null &&
    (JSON.stringify(values) !== JSON.stringify(loaded.values) ||
      JSON.stringify(secrets) !== JSON.stringify(loaded.secrets))

  const applyLoaded = useCallback((next: LoadedEnvironment) => {
    setLoaded(next)
    setValues(cloneValues(next.values))
    setSecrets(cloneValues(next.secrets))
    setConflict(false)
    setError(null)
  }, [])

  const loadByName = useCallback(
    async (name: string): Promise<boolean> => {
      setLoadingName(name)
      setError(null)

      try {
        const next = await loadEnvironment(name)
        applyLoaded(next)
        return true
      } catch (loadError) {
        reportError(loadError, 'Could not load the environment')
        setError(describeError(loadError, 'Could not load the environment'))
        return false
      } finally {
        setLoadingName(null)
      }
    },
    [applyLoaded],
  )

  useEffect(() => {
    let cancelled = false

    async function initialize(): Promise<void> {
      setInitializing(true)
      await refreshList()

      if (cancelled) {
        return
      }

      const state = useEnvironmentStore.getState()
      const preferred =
        state.active ?? state.defaultEnvironment ?? state.environments[0]?.name ?? null

      if (preferred) {
        await loadByName(preferred)
      }

      if (!cancelled) {
        setInitializing(false)
      }
    }

    void initialize()
    return () => {
      cancelled = true
    }
  }, [refreshList, loadByName])

  const requestClose = useCallback(() => {
    if (dirty) {
      setPendingAction(() => onClose)
      return
    }

    onClose()
  }, [dirty, onClose])

  const runOrConfirm = useCallback(
    (action: () => void) => {
      if (dirty) {
        setPendingAction(() => action)
        return
      }

      action()
    },
    [dirty],
  )

  function handleSelect(name: string): void {
    if (name === loaded?.name) {
      return
    }

    runOrConfirm(() => {
      void loadByName(name)
    })
  }

  const handleSave = useCallback(
    async (force = false): Promise<void> => {
      if (!loaded || saving) {
        return
      }

      if (!force) {
        if (
          !dirty ||
          invalidKey !== null ||
          conflict ||
          pendingAction !== null ||
          createOpen ||
          deleteOpen
        ) {
          return
        }
      }

      setSaving(true)

      try {
        const saved = await saveEnvironment(
          loaded.name,
          values,
          secrets,
          loaded.hash,
          loaded.secretHash,
          force,
        )
        applyLoaded(saved)
        toast.success(`Saved environment ${saved.name}`)
        await refreshList()
      } catch (saveError) {
        if (saveError instanceof IpcError && saveError.code === 'CONFLICT') {
          setConflict(true)
        } else {
          reportError(saveError, 'Could not save the environment')
        }
      } finally {
        setSaving(false)
      }
    },
    [
      loaded,
      saving,
      dirty,
      invalidKey,
      conflict,
      pendingAction,
      createOpen,
      deleteOpen,
      values,
      secrets,
      applyLoaded,
      refreshList,
    ],
  )

  const handleReload = useCallback(async (): Promise<void> => {
    if (!loaded) {
      return
    }

    await loadByName(loaded.name)
  }, [loaded, loadByName])

  const handleRefresh = useCallback(async (): Promise<void> => {
    if (refreshing) {
      return
    }

    setRefreshing(true)

    try {
      await refreshList()
      if (loaded && !dirty) {
        await loadByName(loaded.name)
      }
    } finally {
      setRefreshing(false)
    }
  }, [refreshing, refreshList, loaded, dirty, loadByName])

  async function handleActivate(name: string | null): Promise<void> {
    if (activating) {
      return
    }

    setActivating(true)

    try {
      const succeeded = await activate(name)
      if (succeeded) {
        toast.success(name ? `Active environment: ${name}` : 'Environment cleared')
      }
    } finally {
      setActivating(false)
    }
  }

  async function handleCreate(name: string): Promise<boolean> {
    try {
      const created = await createEnvironment(name)
      await refreshList()
      applyLoaded(created)
      toast.success(`Created environment ${created.name}`)
      return true
    } catch (createError) {
      reportError(createError, 'Could not create the environment')
      return false
    }
  }

  async function handleDelete(): Promise<void> {
    if (!loaded) {
      return
    }

    const name = loaded.name

    try {
      await deleteEnvironment(name)
    } catch (deleteError) {
      reportError(deleteError, 'Could not delete the environment')
      return
    }

    setDeleteOpen(false)
    setLoaded(null)
    setValues([])
    setSecrets([])
    setConflict(false)
    setError(null)
    toast.success(`Deleted environment ${name}`)

    await refreshList()
    const state = useEnvironmentStore.getState()
    const next = state.active ?? state.defaultEnvironment ?? state.environments[0]?.name ?? null

    if (next) {
      await loadByName(next)
    }
  }

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void handleSave()
        return
      }

      if (event.key === 'Escape' && pendingAction === null && !createOpen && !deleteOpen) {
        event.preventDefault()
        requestClose()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [handleSave, pendingAction, createOpen, deleteOpen, requestClose])

  const isActive = loaded !== null && active === loaded.name
  const isDefault = loaded !== null && defaultEnvironment === loaded.name
  const selectedSummary = loaded
    ? (environments.find((environment) => environment.name === loaded.name) ?? null)
    : null

  return (
    <Modal open labelledBy={titleId} size="lg" onClose={requestClose}>
      <div className="flex flex-col">
        <header className="flex items-center gap-3 border-b border-border-subtle px-4 py-3">
          <h2 id={titleId} className="text-sm font-semibold text-text-primary">
            Environments
          </h2>

          <div className="ml-auto flex items-center gap-1">
            <button
              type="button"
              aria-label="Refresh environments"
              title="Refresh environments"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
              className="grid size-7 place-items-center rounded text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary disabled:opacity-50"
            >
              {refreshing ? (
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="size-3.5" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              aria-label="Delete environment"
              title="Delete environment"
              disabled={!loaded || saving}
              onClick={() => setDeleteOpen(true)}
              className="grid size-7 place-items-center rounded text-text-muted transition-colors hover:bg-status-danger/10 hover:text-status-danger disabled:opacity-50"
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="Close environments"
              title="Close environments"
              onClick={requestClose}
              className="grid size-7 place-items-center rounded text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="flex h-[min(80vh,44rem)] min-h-0">
          <aside className="flex w-44 shrink-0 flex-col border-r border-border-subtle p-2">
            <button
              type="button"
              onClick={() => setCreateOpen(true)}
              className="inline-flex h-8 items-center justify-center gap-1.5 rounded border border-border-subtle bg-surface-2 px-2 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70"
            >
              <Plus className="size-3" aria-hidden="true" />
              New environment
            </button>

            <div className="mt-2 flex min-h-0 flex-1 flex-col gap-1 overflow-auto pr-1">
              {environments.map((environment) => {
                const selected = loaded?.name === environment.name

                return (
                  <button
                    key={environment.name}
                    type="button"
                    aria-current={selected ? 'true' : undefined}
                    disabled={loadingName !== null}
                    onClick={() => handleSelect(environment.name)}
                    className={`rounded-md border px-2 py-1.5 text-left transition-colors disabled:opacity-60 ${
                      selected
                        ? 'border-accent/40 bg-accent/10'
                        : 'border-transparent hover:bg-surface-2'
                    }`}
                  >
                    <span className="flex items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-text-primary">
                        {environment.name}
                      </span>
                      {environment.name === active && (
                        <span className="shrink-0 rounded border border-accent/30 bg-accent/10 px-1 text-[9px] font-medium text-accent">
                          Active
                        </span>
                      )}
                      {environment.name === defaultEnvironment && (
                        <span className="shrink-0 rounded border border-border-subtle bg-surface-2 px-1 text-[9px] font-medium text-text-muted">
                          Default
                        </span>
                      )}
                    </span>
                    <span className="mt-0.5 block truncate text-[10px] text-text-muted">
                      {summaryLabel(environment)}
                    </span>
                  </button>
                )
              })}
            </div>
          </aside>

          <section className="flex min-w-0 flex-1 flex-col">
            {initializing ? (
              <div className="grid flex-1 place-items-center p-6">
                <p className="inline-flex items-center gap-2 text-xs text-text-muted" role="status">
                  <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  Loading environments…
                </p>
              </div>
            ) : !loaded ? (
              <div className="grid flex-1 place-items-center p-6">
                <div className="text-center">
                  <p className="text-sm font-medium text-text-primary">
                    {environments.length === 0 ? 'No environments yet' : 'Select an environment'}
                  </p>
                  <p className="mt-1 text-[11px] leading-relaxed text-text-muted">
                    {environments.length === 0
                      ? 'Create an environment to store variables for this workspace.'
                      : 'Choose an environment from the list to edit its variables.'}
                  </p>
                  {environments.length === 0 && (
                    <button
                      type="button"
                      onClick={() => setCreateOpen(true)}
                      className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-semibold text-surface-0 transition-colors hover:bg-accent/90"
                    >
                      <Plus className="size-3.5" aria-hidden="true" />
                      New environment
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <>
                <div className="flex items-start gap-3 border-b border-border-subtle px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <h3 className="truncate text-sm font-semibold text-text-primary">
                        {loaded.name}
                      </h3>
                      {isActive && (
                        <span className="shrink-0 rounded border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                          Active
                        </span>
                      )}
                      {isDefault && (
                        <span className="shrink-0 rounded border border-border-subtle bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-text-muted">
                          Default
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-[11px] text-text-muted">
                      {selectedSummary
                        ? `${countLabel(selectedSummary.valueCount, 'variable')} · ${countLabel(
                            selectedSummary.secretCount,
                            'secret',
                          )}`
                        : 'Environment variables'}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {isActive ? (
                      <button
                        type="button"
                        disabled={activating}
                        onClick={() => void handleActivate(null)}
                        className="inline-flex h-7 items-center rounded border border-border-subtle bg-surface-2 px-2 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70 disabled:opacity-50"
                      >
                        Clear active
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={activating}
                        onClick={() => void handleActivate(loaded.name)}
                        className="inline-flex h-7 items-center rounded border border-border-subtle bg-surface-2 px-2 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70 disabled:opacity-50"
                      >
                        Set active
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-auto p-4">
                  {error && (
                    <p
                      role="alert"
                      className="rounded border border-status-danger/30 bg-status-danger/10 px-2 py-1.5 text-[11px] leading-relaxed text-status-danger"
                    >
                      {error}
                    </p>
                  )}

                  {conflict && (
                    <div
                      role="alert"
                      className="rounded border border-status-danger/30 bg-status-danger/10 p-3"
                    >
                      <p className="text-xs font-medium text-status-danger">
                        Environment changed on disk since it was loaded
                      </p>
                      <div className="mt-2 flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleReload()}
                          className="inline-flex h-7 items-center rounded border border-border-subtle bg-surface-2 px-2.5 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70"
                        >
                          Reload
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleSave(true)}
                          className="inline-flex h-7 items-center rounded border border-status-danger/40 bg-status-danger/10 px-2.5 text-[11px] font-medium text-status-danger transition-colors hover:bg-status-danger/20"
                        >
                          Overwrite
                        </button>
                      </div>
                    </div>
                  )}

                  <EnvironmentValueEditor
                    title="Public variables"
                    environmentName={loaded.name}
                    rows={values}
                    onChange={setValues}
                    ariaLabel="Public variable"
                    addLabel="Add public variable"
                    emptyMessage="No public variables yet."
                  />

                  <EnvironmentValueEditor
                    title="Secrets"
                    environmentName={loaded.name}
                    rows={secrets}
                    onChange={setSecrets}
                    ariaLabel="Secret variable"
                    addLabel="Add secret variable"
                    emptyMessage="No secret variables yet."
                    secret
                  />

                  {invalidKey && (
                    <p role="alert" className="text-[11px] leading-relaxed text-status-danger">
                      {invalidKeyMessage(invalidKey)}
                    </p>
                  )}
                </div>

                <footer className="flex items-center justify-between gap-3 border-t border-border-subtle px-4 py-3">
                  <div className="flex items-center gap-2 text-[11px]">
                    <span aria-live="polite" className={dirty ? 'text-accent' : 'text-text-muted'}>
                      {dirty ? 'Unsaved changes' : 'Saved'}
                    </span>
                    <span className="text-text-muted">Ctrl+S saves</span>
                  </div>

                  <button
                    type="button"
                    disabled={!dirty || invalidKey !== null || saving || conflict}
                    onClick={() => void handleSave()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-semibold text-surface-0 transition-colors hover:bg-accent/90 disabled:opacity-50"
                  >
                    {saving && (
                      <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                    )}
                    Save environment
                  </button>
                </footer>
              </>
            )}
          </section>
        </div>
      </div>

      {createOpen && (
        <NameDialog
          open
          title="New environment"
          submitLabel="Create environment"
          validate={validateEnvironmentName}
          onSubmit={async (name) => {
            const created = await handleCreate(name)
            if (created) {
              setCreateOpen(false)
            }
            return created
          }}
          onCancel={() => setCreateOpen(false)}
        />
      )}

      {deleteOpen && loaded && (
        <ConfirmDialog
          open
          tone="danger"
          title="Delete environment?"
          description={`"${loaded.name}" and its secret values will be moved to the Recycle Bin. Both the public and secret files are removed.`}
          confirmLabel="Delete"
          onConfirm={handleDelete}
          onCancel={() => setDeleteOpen(false)}
        />
      )}

      {pendingAction && (
        <ConfirmDialog
          open
          title="Discard unsaved changes?"
          description="Your edits to this environment will be lost."
          confirmLabel="Discard"
          onConfirm={async () => {
            const action = pendingAction
            setPendingAction(null)
            action()
          }}
          onCancel={() => setPendingAction(null)}
        />
      )}
    </Modal>
  )
}
