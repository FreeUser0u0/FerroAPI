import { useCallback, useEffect, useId, useState } from 'react'
import {
  AlertTriangle,
  CircleCheck,
  CircleSlash,
  LoaderCircle,
  Play,
  Plus,
  RefreshCw,
  Save,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import type { LoadedMock, MockRoute } from '@/types'
import { HTTP_METHODS } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { createMock, deleteMock, loadMock, saveMock } from '@/lib/tauri/mock'
import { validateMockName } from '@/lib/mock'
import { useModalGuard } from '@/hooks/useModalGuard'
import { useMockStore } from '@/stores/mockStore'
import { ConfirmDialog } from '@/components/workspace/ConfirmDialog'
import { NameDialog } from '@/components/workspace/NameDialog'
import { Modal } from '@/components/ui/Modal'
import { inputClassName, labelClassName } from '@/components/ui/formStyles'
import { KeyValueEditor } from '@/components/request/KeyValueEditor'

interface MockManagerProps {
  onClose: () => void
}

function cloneRoute(route: MockRoute): MockRoute {
  return {
    ...route,
    headers: route.headers.map((header) => ({ ...header })),
  }
}

function describeError(error: unknown, fallback: string): string {
  if (error instanceof IpcError) {
    return error.detail
      ? `${error.code}: ${error.message} (${error.detail})`
      : `${error.code}: ${error.message}`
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

/**
 * Mock route manager. The store owns the list and server status; this dialog
 * owns the loaded editor draft and its conflict state.
 */
export function MockManager({ onClose }: MockManagerProps) {
  const titleId = useId()
  useModalGuard(true)

  const mocks = useMockStore((state) => state.mocks)
  const status = useMockStore((state) => state.status)
  const busy = useMockStore((state) => state.busy)
  const refresh = useMockStore((state) => state.refresh)
  const start = useMockStore((state) => state.start)
  const stop = useMockStore((state) => state.stop)
  const reloadServer = useMockStore((state) => state.reload)

  const [loaded, setLoaded] = useState<LoadedMock | null>(null)
  const [draft, setDraft] = useState<MockRoute | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [initializing, setInitializing] = useState(true)
  const [loadingName, setLoadingName] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [discardOpen, setDiscardOpen] = useState(false)
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null)

  const dirty =
    loaded !== null && draft !== null && JSON.stringify(draft) !== JSON.stringify(loaded.mock)

  const applyLoaded = useCallback((next: LoadedMock) => {
    setLoaded(next)
    setDraft(cloneRoute(next.mock))
    setConflict(false)
    setError(null)
  }, [])

  const loadByName = useCallback(
    async (name: string): Promise<boolean> => {
      setLoadingName(name)
      try {
        const next = await loadMock(name)
        applyLoaded(next)
        setSelected(name)
        return true
      } catch (loadError) {
        reportError(loadError, 'Could not load the mock')
        setError(describeError(loadError, 'Could not load the mock'))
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
      await refresh()
      if (cancelled) {
        return
      }
      const first = useMockStore.getState().mocks[0]?.name
      if (first) {
        await loadByName(first)
      }
      if (!cancelled) {
        setInitializing(false)
      }
    }

    void initialize()
    return () => {
      cancelled = true
    }
  }, [loadByName, refresh])

  function requestSelect(name: string): void {
    if (name === selected || loadingName) {
      return
    }
    const action = () => {
      void loadByName(name)
    }
    if (dirty) {
      setPendingAction(() => action)
      setDiscardOpen(true)
      return
    }
    action()
  }

  function requestClose(): void {
    if (dirty) {
      setPendingAction(() => onClose)
      setDiscardOpen(true)
      return
    }
    onClose()
  }

  async function handleSave(force: boolean): Promise<void> {
    if (!loaded || !draft || saving) {
      return
    }
    setSaving(true)
    setError(null)
    try {
      const saved = await saveMock(loaded.name, draft, loaded.hash, force)
      applyLoaded(saved)
      setConflict(false)
      await refresh()
      toast.success(`Saved ${saved.name}`)
    } catch (saveError) {
      if (saveError instanceof IpcError && saveError.code === 'CONFLICT') {
        setConflict(true)
      } else {
        reportError(saveError, 'Could not save the mock')
      }
      setError(describeError(saveError, 'Could not save the mock'))
    } finally {
      setSaving(false)
    }
  }

  async function handleCreate(name: string): Promise<boolean> {
    try {
      const created = await createMock(name)
      await refresh()
      applyLoaded(created)
      setSelected(created.name)
      toast.success(`Created ${created.name}`)
      return true
    } catch (error) {
      reportError(error, 'Could not create the mock')
      return false
    }
  }

  async function handleDelete(): Promise<void> {
    if (!selected) {
      return
    }
    try {
      await deleteMock(selected)
      setDeleteOpen(false)
      setLoaded(null)
      setDraft(null)
      setSelected(null)
      await refresh()
      const first = useMockStore.getState().mocks[0]?.name
      if (first) {
        await loadByName(first)
      }
      toast.success('Mock moved to the Recycle Bin')
    } catch (deleteError) {
      reportError(deleteError, 'Could not delete the mock')
    }
  }

  function updateDraft(patch: Partial<MockRoute>): void {
    setDraft((current) => (current ? { ...current, ...patch } : current))
  }

  return (
    <Modal open labelledBy={titleId} size="xl" onClose={requestClose}>
      <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-5 py-3">
        <div>
          <h2 id={titleId} className="text-sm font-semibold text-text-primary">
            Mock server
          </h2>
          <p className="mt-0.5 text-[11px] text-text-muted">
            Routes live in <span className="font-mono">.ferroapi/mocks/</span> and are tracked in
            Git.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <span
            className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[10px] font-medium ${
              status.running
                ? 'border-status-success/40 bg-status-success/10 text-status-success'
                : 'border-border-subtle bg-surface-2 text-text-muted'
            }`}
          >
            <span
              className={`size-1.5 rounded-full ${status.running ? 'bg-status-success' : 'bg-text-muted'}`}
            />
            {status.running ? `Running · ${status.port}` : 'Stopped'}
          </span>

          {status.running ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void stop()}
              className="inline-flex h-7 items-center gap-1 rounded border border-border-subtle bg-surface-2 px-2 text-[11px] font-medium text-text-primary hover:bg-surface-2/70 disabled:opacity-50"
            >
              <Square className="size-3" aria-hidden="true" />
              Stop
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => void start()}
              className="inline-flex h-7 items-center gap-1 rounded bg-accent px-2.5 text-[11px] font-semibold text-surface-0 hover:bg-accent/90 disabled:opacity-50"
            >
              <Play className="size-3" aria-hidden="true" />
              Start
            </button>
          )}

          <button
            type="button"
            disabled={busy}
            onClick={() => void reloadServer()}
            aria-label="Reload mock routes"
            title="Reload mock routes"
            className="grid size-7 place-items-center rounded border border-border-subtle bg-surface-2 text-text-muted hover:text-text-primary disabled:opacity-50"
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={requestClose}
            aria-label="Close mock server"
            className="grid size-7 place-items-center rounded text-text-muted hover:bg-surface-2 hover:text-text-primary"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="flex h-[68vh] min-h-0">
        <aside className="flex w-64 shrink-0 flex-col border-r border-border-subtle">
          <div className="flex items-center gap-2 border-b border-border-subtle px-3 py-2">
            <button
              type="button"
              onClick={() => setCreateOpen(true)}
              className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded border border-border-subtle bg-surface-2 text-[11px] font-medium text-text-primary hover:bg-surface-2/70"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              New mock
            </button>
            <button
              type="button"
              onClick={() => void refresh()}
              aria-label="Refresh mocks"
              title="Refresh mocks"
              className="grid size-7 place-items-center rounded border border-border-subtle bg-surface-2 text-text-muted hover:text-text-primary"
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-auto p-2">
            {initializing ? (
              <p className="flex items-center gap-1.5 px-2 py-3 text-[11px] text-text-muted">
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                Loading mocks…
              </p>
            ) : mocks.length === 0 ? (
              <p className="px-2 py-3 text-[11px] leading-relaxed text-text-muted">
                No mocks yet. Create a route to start serving it locally.
              </p>
            ) : (
              <ul className="flex flex-col gap-0.5" aria-label="Mock routes">
                {mocks.map((mock) => {
                  const active = mock.name === selected
                  return (
                    <li key={mock.name}>
                      <button
                        type="button"
                        onClick={() => requestSelect(mock.name)}
                        aria-current={active ? 'true' : undefined}
                        className={`flex w-full flex-col gap-0.5 rounded px-2 py-1.5 text-left transition-colors ${
                          active
                            ? 'bg-accent/10 text-text-primary'
                            : 'text-text-muted hover:bg-surface-2 hover:text-text-primary'
                        }`}
                      >
                        <span className="flex items-center gap-1.5 text-xs font-medium">
                          <span
                            className={`size-1.5 shrink-0 rounded-full ${
                              mock.enabled ? 'bg-status-success' : 'bg-text-muted/50'
                            }`}
                            aria-hidden="true"
                          />
                          <span className="truncate">{mock.name}</span>
                        </span>
                        <span className="truncate pl-3 font-mono text-[10px] text-text-muted">
                          {mock.method} {mock.path} · {mock.status}
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </aside>

        <div className="min-w-0 flex-1 overflow-auto">
          {loadingName ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-text-muted">
              <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
              Loading {loadingName}…
            </div>
          ) : draft && loaded ? (
            <div className="flex flex-col gap-4 p-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-text-primary">{loaded.name}</h3>
                  <p className="mt-0.5 font-mono text-[10px] text-text-muted">
                    {loaded.name}.ferro-mock.json
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {dirty && (
                    <span className="text-[10px] font-medium text-status-warning">Unsaved</span>
                  )}
                  <button
                    type="button"
                    disabled={saving || !draft.path.startsWith('/')}
                    onClick={() => void handleSave(false)}
                    className="inline-flex h-8 items-center gap-1.5 rounded bg-accent px-3 text-xs font-semibold text-surface-0 hover:bg-accent/90 disabled:opacity-50"
                  >
                    {saving ? (
                      <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Save className="size-3.5" aria-hidden="true" />
                    )}
                    Save
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeleteOpen(true)}
                    aria-label="Delete mock"
                    title="Delete mock"
                    className="grid size-8 place-items-center rounded border border-border-subtle bg-surface-2 text-text-muted hover:text-status-danger"
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>

              {conflict && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded border border-status-danger/40 bg-status-danger/10 px-3 py-2 text-[11px] text-status-danger"
                >
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <div className="flex-1">
                    <p className="font-medium">This mock changed on disk.</p>
                    <p className="mt-0.5 text-text-muted">
                      Reload to discard your edits, or overwrite the file with your version.
                    </p>
                    <div className="mt-1.5 flex gap-2">
                      <button
                        type="button"
                        onClick={() => void loadByName(loaded.name)}
                        className="rounded border border-border-subtle bg-surface-2 px-2 py-0.5 text-[10px] text-text-primary"
                      >
                        Reload from disk
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSave(true)}
                        className="rounded bg-status-danger px-2 py-0.5 text-[10px] font-semibold text-surface-0"
                      >
                        Overwrite
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {error && (
                <p role="alert" className="text-[11px] text-status-danger">
                  {error}
                </p>
              )}

              <div className="grid grid-cols-[8rem_1fr_6rem_7rem] items-end gap-3">
                <label className="flex flex-col gap-1">
                  <span className={labelClassName}>Method</span>
                  <select
                    aria-label="Mock method"
                    value={draft.method}
                    onChange={(event) =>
                      updateDraft({ method: event.target.value as MockRoute['method'] })
                    }
                    className={inputClassName}
                  >
                    {HTTP_METHODS.map((method) => (
                      <option key={method} value={method}>
                        {method}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="flex flex-col gap-1">
                  <span className={labelClassName}>Path</span>
                  <input
                    aria-label="Mock path"
                    value={draft.path}
                    onChange={(event) => updateDraft({ path: event.target.value })}
                    placeholder="/users/:id"
                    spellCheck={false}
                    className={inputClassName}
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className={labelClassName}>Status</span>
                  <input
                    aria-label="Mock status"
                    type="number"
                    min={100}
                    max={599}
                    value={draft.status}
                    onChange={(event) => updateDraft({ status: Number(event.target.value) || 0 })}
                    className={inputClassName}
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className={labelClassName}>Delay (ms)</span>
                  <input
                    aria-label="Mock delay"
                    type="number"
                    min={0}
                    max={60000}
                    value={draft.delayMs}
                    onChange={(event) =>
                      updateDraft({ delayMs: Math.max(0, Number(event.target.value) || 0) })
                    }
                    className={inputClassName}
                  />
                </label>
              </div>

              <label className="flex items-center gap-2 text-[11px] text-text-primary">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(event) => updateDraft({ enabled: event.target.checked })}
                  className="size-3.5 accent-accent"
                />
                Serve this route
                {!draft.enabled && (
                  <span className="inline-flex items-center gap-1 text-text-muted">
                    <CircleSlash className="size-3" aria-hidden="true" />
                    disabled routes are listed but never matched
                  </span>
                )}
              </label>

              <section>
                <h4 className={`${labelClassName} mb-2`}>Response headers</h4>
                <KeyValueEditor
                  rows={draft.headers}
                  onChange={(headers) => updateDraft({ headers })}
                  ariaLabel="Mock response header"
                  addLabel="Add response header"
                  emptyMessage="No response headers. A non-empty body gets text/plain by default."
                  keyPlaceholder="Content-Type"
                  valuePlaceholder="application/json"
                />
              </section>

              <label className="flex flex-col gap-1">
                <span className={labelClassName}>Response body</span>
                <textarea
                  aria-label="Mock response body"
                  value={draft.body}
                  onChange={(event) => updateDraft({ body: event.target.value })}
                  rows={9}
                  spellCheck={false}
                  placeholder='{"ok":true}'
                  className="w-full resize-y rounded-md border border-border-subtle bg-surface-0 p-3 font-mono text-xs text-text-primary placeholder:text-text-muted/60 focus:border-accent focus:outline-none"
                />
              </label>

              <p className="flex items-center gap-1.5 text-[10px] text-text-muted">
                <CircleCheck className="size-3" aria-hidden="true" />
                Saved routes reload automatically while the server is running.
              </p>
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
              <p className="text-xs font-medium text-text-primary">No mock selected</p>
              <p className="max-w-xs text-[11px] leading-relaxed text-text-muted">
                Create a mock route to define a method, path, status, headers and response body.
              </p>
              <button
                type="button"
                onClick={() => setCreateOpen(true)}
                className="mt-1 inline-flex h-8 items-center gap-1.5 rounded bg-accent px-3 text-xs font-semibold text-surface-0 hover:bg-accent/90"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                New mock
              </button>
            </div>
          )}
        </div>
      </div>

      {createOpen && (
        <NameDialog
          open
          title="New mock"
          submitLabel="Create mock"
          description="The name becomes the Git-tracked file name."
          validate={validateMockName}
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
          title="Delete mock?"
          description={`"${loaded.name}" will be moved to the Recycle Bin. The running server reloads the remaining routes.`}
          confirmLabel="Delete"
          onConfirm={handleDelete}
          onCancel={() => setDeleteOpen(false)}
        />
      )}

      {discardOpen && pendingAction && (
        <ConfirmDialog
          open
          title="Discard unsaved changes?"
          description="Your edits to this mock will be lost."
          confirmLabel="Discard"
          onConfirm={async () => {
            const action = pendingAction
            setDiscardOpen(false)
            setPendingAction(null)
            action()
          }}
          onCancel={() => {
            setDiscardOpen(false)
            setPendingAction(null)
          }}
        />
      )}
    </Modal>
  )
}
