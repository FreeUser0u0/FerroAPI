import { useState } from 'react'
import {
  Download,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  FolderPlus,
  LoaderCircle,
  Plus,
  RefreshCw,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import type { TreeNode } from '@/types'
import { createEmptyRequest } from '@/stores/requestStore'
import { openRequestPath } from '@/stores/tabSession'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { folderForSelection } from '@/lib/workspaceTree'
import { panelHeadingClassName } from '@/components/ui/formStyles'
import { ConfirmDialog } from './ConfirmDialog'
import { ImportDialog } from './ImportDialog'
import { MoveDialog } from './MoveDialog'
import { NameDialog } from './NameDialog'
import { WorkspaceTree } from './WorkspaceTree'

type DialogState =
  | { kind: 'request' }
  | { kind: 'folder' }
  | { kind: 'import' }
  | { kind: 'rename'; node: TreeNode }
  | { kind: 'move'; node: TreeNode }
  | { kind: 'delete'; node: TreeNode }
  | null

export function WorkspacePanel() {
  const info = useWorkspaceStore((state) => state.info)
  const tree = useWorkspaceStore((state) => state.tree)
  const loading = useWorkspaceStore((state) => state.loading)
  const error = useWorkspaceStore((state) => state.error)
  const selectedPath = useWorkspaceStore((state) => state.selectedPath)
  const showEmptyFolders = useWorkspaceStore((state) => state.showEmptyFolders)
  const [dialog, setDialog] = useState<DialogState>(null)

  const selectedFolder = folderForSelection(tree?.nodes ?? [], selectedPath)
  const folderLabel = selectedFolder === '' ? 'the workspace root' : selectedFolder

  async function handleCreateRequest(name: string): Promise<boolean> {
    const created = await useWorkspaceStore.getState().createRequest(name, createEmptyRequest())

    if (!created) {
      return false
    }

    toast.success(`Created ${created.name}`)
    useWorkspaceStore.getState().select(created.path)
    setDialog(null)
    void openRequestPath(created.path)
    return true
  }

  async function handleCreateFolder(name: string): Promise<boolean> {
    const folder = await useWorkspaceStore.getState().createFolder(name)
    if (!folder) {
      return false
    }

    toast.success(`Created folder ${folder.name}`)
    setDialog(null)
    return true
  }

  async function handleRename(name: string): Promise<boolean> {
    if (!dialog || dialog.kind !== 'rename') {
      return false
    }

    const change = await useWorkspaceStore.getState().rename(dialog.node.path, name)
    if (!change) {
      return false
    }

    toast.success(`Renamed to ${change.name}`)
    setDialog(null)
    return true
  }

  async function handleDuplicate(node: TreeNode): Promise<void> {
    const change = await useWorkspaceStore.getState().duplicate(node.path)
    if (!change) {
      return
    }

    const skipped =
      change.skippedFiles > 0
        ? ` (${change.skippedFiles} other file${change.skippedFiles === 1 ? '' : 's'} skipped)`
        : ''
    toast.success(`Created ${change.name}${skipped}`)
  }

  async function handleMove(destination: string): Promise<boolean> {
    if (!dialog || dialog.kind !== 'move') {
      return false
    }

    const node = dialog.node
    const change = await useWorkspaceStore.getState().move(node.path, destination)
    if (!change) {
      return false
    }

    if (change.from === change.to) {
      toast.info(`${node.name} is already in that folder`)
    } else {
      toast.success(`Moved ${node.name}`)
    }
    setDialog(null)
    return true
  }

  async function handleDelete(): Promise<void> {
    if (!dialog || dialog.kind !== 'delete') {
      return
    }

    const entry = dialog.node
    const deleted = await useWorkspaceStore.getState().delete(entry.path)

    if (deleted) {
      toast.success(`Moved ${entry.name} to the Recycle Bin`)
      setDialog(null)
    }
  }

  return (
    <section aria-labelledby="workspace-heading" className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2">
        <h2 id="workspace-heading" className={panelHeadingClassName}>
          Workspace
        </h2>

        {info && (
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              aria-label={showEmptyFolders ? 'Hide empty folders' : 'Show empty folders'}
              aria-pressed={showEmptyFolders}
              title={showEmptyFolders ? 'Hide empty folders' : 'Show empty folders'}
              disabled={loading}
              onClick={() =>
                void useWorkspaceStore.getState().setShowEmptyFolders(!showEmptyFolders)
              }
              className={`grid size-6 place-items-center rounded transition-colors disabled:opacity-50 ${
                showEmptyFolders
                  ? 'bg-accent/15 text-accent'
                  : 'text-text-muted hover:bg-surface-2 hover:text-text-primary'
              }`}
            >
              {showEmptyFolders ? (
                <Eye className="size-3.5" aria-hidden="true" />
              ) : (
                <EyeOff className="size-3.5" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              aria-label="Refresh workspace tree"
              title="Refresh workspace tree"
              disabled={loading}
              onClick={() => void useWorkspaceStore.getState().refresh()}
              className="grid size-6 place-items-center rounded text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary disabled:opacity-50"
            >
              {loading ? (
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="size-3.5" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              aria-label="Close workspace"
              title="Close workspace"
              onClick={() => void useWorkspaceStore.getState().close()}
              className="grid size-6 place-items-center rounded text-text-muted transition-colors hover:bg-status-danger/10 hover:text-status-danger"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      {!info ? (
        <div className="mt-2 rounded-md border border-dashed border-border-subtle bg-surface-0/50 p-3">
          <div className="flex items-center gap-2">
            <FolderOpen className="size-4 shrink-0 text-text-muted" aria-hidden="true" />
            <p className="truncate text-xs font-medium text-text-primary">No workspace open</p>
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-text-muted">
            FerroAPI works on a normal folder in your repository. Requests are plain JSON files, so
            you can review, branch and merge them with Git.
          </p>
          <button
            type="button"
            disabled={loading}
            onClick={() => void useWorkspaceStore.getState().open()}
            className="mt-3 inline-flex h-8 w-full items-center justify-center gap-1.5 rounded border border-accent/30 bg-accent/10 px-2 text-[11px] font-medium text-accent transition-colors hover:bg-accent/15 disabled:opacity-60"
          >
            {loading ? (
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <FolderOpen className="size-3.5" aria-hidden="true" />
            )}
            {loading ? 'Opening…' : 'Open workspace'}
          </button>
        </div>
      ) : (
        <>
          <div className="mt-2 rounded-md border border-border-subtle bg-surface-0/50 p-3">
            <div className="flex items-center gap-2">
              <FolderOpen className="size-4 shrink-0 text-accent" aria-hidden="true" />
              <p className="min-w-0 flex-1 truncate text-xs font-medium text-text-primary">
                {info.name}
              </p>
              <span className="shrink-0 rounded border border-border-subtle bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-text-muted">
                {tree?.requestCount ?? 0}
              </span>
            </div>
            <p
              title={info.root}
              className="mt-1 truncate font-mono text-[10px] leading-relaxed text-text-muted"
            >
              {info.root}
            </p>
          </div>

          <div className="mt-2 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setDialog({ kind: 'request' })}
              className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded border border-border-subtle bg-surface-2 px-2 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70"
            >
              <Plus className="size-3" aria-hidden="true" />
              New request
            </button>
            <button
              type="button"
              onClick={() => setDialog({ kind: 'folder' })}
              className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded border border-border-subtle bg-surface-2 px-2 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70"
            >
              <FolderPlus className="size-3" aria-hidden="true" />
              New folder
            </button>
          </div>

          <button
            type="button"
            onClick={() => setDialog({ kind: 'import' })}
            className="mt-1.5 inline-flex h-7 w-full items-center justify-center gap-1 rounded border border-border-subtle bg-surface-2 px-2 text-[11px] font-medium text-text-primary transition-colors hover:bg-surface-2/70"
          >
            <Download className="size-3" aria-hidden="true" />
            Import…
          </button>

          {error && (
            <p
              role="alert"
              className="mt-2 rounded border border-status-danger/30 bg-status-danger/10 px-2 py-1.5 text-[11px] leading-relaxed text-status-danger"
            >
              {error}
            </p>
          )}

          <div className="mt-2 min-h-0 flex-1 overflow-auto pr-1">
            {!tree && loading && (
              <p className="px-2 py-4 text-center text-[11px] text-text-muted" role="status">
                Loading workspace…
              </p>
            )}

            {!tree && !loading && (
              <div className="rounded-md border border-dashed border-border-subtle bg-surface-1/40 p-3 text-center">
                <p className="text-xs font-medium text-text-primary">Workspace tree unavailable</p>
                <p className="mt-1 text-[11px] leading-relaxed text-text-muted">
                  The folder could not be scanned. Fix the problem and try again.
                </p>
                <button
                  type="button"
                  onClick={() => void useWorkspaceStore.getState().refresh()}
                  className="mt-2 inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-accent transition-colors hover:bg-accent/10"
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  Try again
                </button>
              </div>
            )}

            {tree && tree.nodes.length === 0 && (
              <div className="rounded-md border border-dashed border-border-subtle bg-surface-1/40 p-4 text-center">
                <FileText className="mx-auto size-5 text-text-muted" aria-hidden="true" />
                <p className="mt-2 text-xs font-medium text-text-primary">No requests yet</p>
                <p className="mt-1 text-[11px] leading-relaxed text-text-muted">
                  Requests are saved as <span className="font-mono">.ferro.json</span> files in the
                  folder you choose.
                </p>
                <button
                  type="button"
                  onClick={() => setDialog({ kind: 'request' })}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-accent transition-colors hover:bg-accent/10"
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  Create first request
                </button>
              </div>
            )}

            {tree && tree.nodes.length > 0 && (
              <WorkspaceTree
                nodes={tree.nodes}
                selectedPath={selectedPath}
                onSelect={(path) => useWorkspaceStore.getState().select(path)}
                onOpen={(path) => void openRequestPath(path)}
                onRename={(node) => setDialog({ kind: 'rename', node })}
                onDuplicate={(node) => void handleDuplicate(node)}
                onMove={(node) => setDialog({ kind: 'move', node })}
                onDelete={(node) => setDialog({ kind: 'delete', node })}
              />
            )}
          </div>
        </>
      )}

      {dialog?.kind === 'request' && (
        <NameDialog
          open
          title="New request"
          submitLabel="Create request"
          description={
            <>
              Creates a new request file in{' '}
              <span className="font-mono text-text-primary">{folderLabel}</span>.
            </>
          }
          onSubmit={handleCreateRequest}
          onCancel={() => setDialog(null)}
        />
      )}

      {dialog?.kind === 'folder' && (
        <NameDialog
          open
          title="New folder"
          submitLabel="Create folder"
          description={
            <>
              Creates a folder inside{' '}
              <span className="font-mono text-text-primary">{folderLabel}</span>.
            </>
          }
          onSubmit={handleCreateFolder}
          onCancel={() => setDialog(null)}
        />
      )}

      {dialog?.kind === 'rename' && (
        <NameDialog
          open
          title={`Rename ${dialog.node.kind === 'folder' ? 'folder' : 'request'}`}
          submitLabel="Rename"
          initialValue={dialog.node.name}
          description={
            <>
              Renames <span className="font-mono text-text-primary">{dialog.node.name}</span>. Open
              tabs follow the new path.
            </>
          }
          onSubmit={handleRename}
          onCancel={() => setDialog(null)}
        />
      )}

      {dialog?.kind === 'move' && tree && (
        <MoveDialog
          open
          node={dialog.node}
          nodes={tree.nodes}
          onMove={handleMove}
          onCancel={() => setDialog(null)}
        />
      )}

      {dialog?.kind === 'import' && <ImportDialog onClose={() => setDialog(null)} />}

      {dialog?.kind === 'delete' && (
        <ConfirmDialog
          open
          tone="danger"
          title={dialog.node.kind === 'folder' ? 'Delete folder?' : 'Delete request?'}
          description={
            dialog.node.kind === 'folder'
              ? `"${dialog.node.name}" and everything inside it will be moved to the Recycle Bin. Open tabs under it will close.`
              : `"${dialog.node.name}" will be moved to the Recycle Bin.`
          }
          confirmLabel="Delete"
          onConfirm={handleDelete}
          onCancel={() => setDialog(null)}
        />
      )}
    </section>
  )
}
