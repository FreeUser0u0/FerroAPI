import { useEffect, useId, useRef, useState } from 'react'
import { Folder, LoaderCircle } from 'lucide-react'
import type { TreeNode } from '@/types'
import { findParentPath, isPathInside, sortTreeNodes } from '@/lib/workspaceTree'
import { useModalGuard } from '@/hooks/useModalGuard'
import { Modal } from '@/components/ui/Modal'

interface MoveDialogProps {
  open: boolean
  node: TreeNode
  nodes: readonly TreeNode[]
  onMove: (destination: string) => Promise<boolean>
  onCancel: () => void
}

interface FolderOption {
  path: string
  label: string
  depth: number
}

function collectFolders(node: TreeNode, nodes: readonly TreeNode[]): FolderOption[] {
  const currentParent = findParentPath(nodes, node.path) ?? ''
  const options: FolderOption[] = []

  if (currentParent !== '') {
    options.push({ path: '', label: 'Workspace root', depth: 0 })
  }

  function visit(list: readonly TreeNode[], depth: number): void {
    for (const child of sortTreeNodes(list)) {
      if (child.kind !== 'folder') {
        continue
      }

      // Never offer the folder's own path or anything below it.
      if (node.kind === 'folder' && isPathInside(node.path, child.path)) {
        continue
      }

      const isCurrentParent = child.path === currentParent
      if (!isCurrentParent) {
        options.push({ path: child.path, label: child.name, depth })
      }

      // Descendants of the current parent can still be valid destinations.
      visit(child.children ?? [], isCurrentParent ? depth : depth + 1)
    }
  }

  visit(nodes, currentParent === '' ? 0 : 1)
  return options
}

export function MoveDialog({ open, node, nodes, onMove, onCancel }: MoveDialogProps) {
  const titleId = useId()
  useModalGuard(open)

  const options = collectFolders(node, nodes)
  const [selected, setSelected] = useState(options[0]?.path ?? '')
  const [busy, setBusy] = useState(false)
  const cancelRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (open) {
      cancelRef.current?.focus()
    }
  }, [open])

  async function handleConfirm(): Promise<void> {
    if (busy || options.length === 0) {
      return
    }

    setBusy(true)
    try {
      await onMove(selected)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      labelledBy={titleId}
      onClose={() => {
        if (!busy) {
          onCancel()
        }
      }}
    >
      <div className="px-5 py-4">
        <h2 id={titleId} className="text-sm font-semibold text-text-primary">
          Move {node.kind === 'folder' ? 'folder' : 'request'}
        </h2>
        <p className="mt-1 text-[11px] leading-relaxed text-text-muted">
          Choose the folder to move{' '}
          <span className="font-medium text-text-primary">{node.name}</span> into.
        </p>

        {options.length === 0 ? (
          <p className="mt-4 rounded-md border border-dashed border-border-subtle bg-surface-0/50 px-3 py-4 text-center text-[11px] text-text-muted">
            There is no other folder to move this entry into.
          </p>
        ) : (
          <fieldset className="mt-3 flex max-h-64 flex-col gap-1 overflow-auto rounded-md border border-border-subtle bg-surface-0/50 p-2">
            <legend className="sr-only">Destination folder</legend>
            {options.map((option, index) => (
              <label
                key={option.path || 'root'}
                title={option.path || undefined}
                style={{ paddingLeft: `${8 + option.depth * 14}px` }}
                className={`flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs transition-colors ${
                  selected === option.path
                    ? 'bg-accent/15 text-text-primary'
                    : 'text-text-muted hover:bg-surface-2/60 hover:text-text-primary'
                }`}
              >
                <input
                  type="radio"
                  name="move-destination"
                  value={option.path}
                  checked={selected === option.path}
                  autoFocus={index === 0}
                  onChange={() => setSelected(option.path)}
                  className="size-3.5 accent-accent"
                />
                <Folder className="size-3.5 shrink-0 text-accent/80" aria-hidden="true" />
                <span className="truncate">{option.label}</span>
              </label>
            ))}
          </fieldset>
        )}
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-border-subtle px-5 py-3">
        <button
          ref={cancelRef}
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="inline-flex h-8 items-center rounded-md border border-border-subtle bg-surface-2 px-3 text-xs font-medium text-text-primary transition-colors hover:bg-surface-2/70 disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => void handleConfirm()}
          disabled={busy || options.length === 0}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-semibold text-surface-0 transition-colors hover:bg-accent/90 disabled:opacity-50"
        >
          {busy && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
          Move here
        </button>
      </div>
    </Modal>
  )
}
