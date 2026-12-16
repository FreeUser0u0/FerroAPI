import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { ArrowRight, ChevronDown, ChevronRight, Copy, Pencil, Trash2 } from 'lucide-react'
import type { TreeNode } from '@/types'
import { classifyWorkspaceEntry } from '@/lib/fileIcons'
import { FileTypeIcon } from '@/components/ui/FileTypeIcon'
import {
  firstChildPath,
  flattenTree,
  moveSelection,
  parentRowPath,
  type FlatTreeRow,
} from '@/lib/workspaceTree'

interface WorkspaceTreeProps {
  nodes: readonly TreeNode[]
  selectedPath: string | null
  onSelect: (path: string) => void
  onOpen: (path: string) => void
  onRename: (node: TreeNode) => void
  onDuplicate: (node: TreeNode) => void
  onMove: (node: TreeNode) => void
  onDelete: (node: TreeNode) => void
}

export function WorkspaceTree({
  nodes,
  selectedPath,
  onSelect,
  onOpen,
  onRename,
  onDuplicate,
  onMove,
  onDelete,
}: WorkspaceTreeProps) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const rowRefs = useRef(new Map<string, HTMLDivElement>())
  const rows = flattenTree(nodes, expanded)
  const firstPath = rows[0]?.node.path ?? null
  const hasSelection = selectedPath !== null && rows.some((row) => row.node.path === selectedPath)
  const tabbablePath = hasSelection ? selectedPath : firstPath

  function setRowRef(path: string) {
    return (element: HTMLDivElement | null): void => {
      if (element) {
        rowRefs.current.set(path, element)
      } else {
        rowRefs.current.delete(path)
      }
    }
  }

  function toggleExpanded(path: string): void {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(path)) {
        next.delete(path)
      } else {
        next.add(path)
      }
      return next
    })
  }

  function expandFolder(path: string): void {
    setExpanded((current) => {
      if (current.has(path)) {
        return current
      }

      return new Set(current).add(path)
    })
  }

  function collapseFolder(path: string): void {
    setExpanded((current) => {
      if (!current.has(path)) {
        return current
      }

      const next = new Set(current)
      next.delete(path)
      return next
    })
  }

  function selectAndFocus(path: string): void {
    onSelect(path)
    rowRefs.current.get(path)?.focus()
  }

  function openRow(row: FlatTreeRow): void {
    if (row.node.kind === 'folder') {
      toggleExpanded(row.node.path)
      return
    }

    onOpen(row.node.path)
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>, row: FlatTreeRow): void {
    if (event.target !== event.currentTarget) {
      return
    }

    const path = row.node.path

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const next = moveSelection(rows, path, event.key === 'ArrowDown' ? 1 : -1)
      if (next) {
        selectAndFocus(next)
      }
      return
    }

    if (event.key === 'ArrowRight') {
      if (row.node.kind !== 'folder') {
        return
      }

      event.preventDefault()
      if (!expanded.has(path)) {
        expandFolder(path)
        return
      }

      const child = firstChildPath(rows, path)
      if (child) {
        selectAndFocus(child)
      }
      return
    }

    if (event.key === 'ArrowLeft') {
      if (row.node.kind === 'folder' && expanded.has(path)) {
        event.preventDefault()
        collapseFolder(path)
        return
      }

      const parent = parentRowPath(rows, path)
      if (parent) {
        event.preventDefault()
        selectAndFocus(parent)
      }
      return
    }

    if (event.key === 'Enter') {
      event.preventDefault()
      onSelect(path)
      openRow(row)
      return
    }

    if (event.key === ' ') {
      event.preventDefault()
      onSelect(path)
    }
  }

  return (
    <div role="tree" aria-label="Workspace files" className="flex flex-col gap-0.5">
      {rows.map((row) => {
        const { node, depth } = row
        const isFolder = node.kind === 'folder'
        const isExpanded = isFolder && expanded.has(node.path)
        const isSelected = selectedPath === node.path

        return (
          <div
            key={node.path}
            ref={setRowRef(node.path)}
            role="treeitem"
            aria-level={depth + 1}
            aria-selected={isSelected}
            aria-expanded={isFolder ? isExpanded : undefined}
            aria-label={node.name}
            tabIndex={tabbablePath === node.path ? 0 : -1}
            title={node.path}
            onClick={() => {
              onSelect(node.path)
              openRow(row)
            }}
            onKeyDown={(event) => handleKeyDown(event, row)}
            style={{ paddingLeft: `${6 + depth * 14}px` }}
            className={`group flex h-7 cursor-pointer select-none items-center gap-1.5 rounded pr-1 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${
              isSelected
                ? 'bg-accent/15 text-text-primary'
                : 'text-text-muted hover:bg-surface-2/60 hover:text-text-primary'
            }`}
          >
            <span className="grid size-3.5 shrink-0 place-items-center">
              {isFolder &&
                (isExpanded ? (
                  <ChevronDown className="size-3.5" aria-hidden="true" />
                ) : (
                  <ChevronRight className="size-3.5" aria-hidden="true" />
                ))}
            </span>

            <FileTypeIcon
              icon={classifyWorkspaceEntry(node, { open: isExpanded })}
              size={14}
              className="shrink-0"
            />

            <span className="min-w-0 flex-1 truncate">{node.name}</span>

            <div
              className={`flex shrink-0 items-center transition-opacity ${
                isSelected
                  ? 'opacity-100'
                  : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'
              }`}
            >
              <button
                type="button"
                aria-label={`Rename ${node.name}`}
                title="Rename…"
                onClick={(event) => {
                  event.stopPropagation()
                  onRename(node)
                }}
                className="grid size-6 shrink-0 place-items-center rounded text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                <Pencil className="size-3" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label={`Duplicate ${node.name}`}
                title="Duplicate"
                onClick={(event) => {
                  event.stopPropagation()
                  void onDuplicate(node)
                }}
                className="grid size-6 shrink-0 place-items-center rounded text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                <Copy className="size-3" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label={`Move ${node.name}`}
                title="Move…"
                onClick={(event) => {
                  event.stopPropagation()
                  onMove(node)
                }}
                className="grid size-6 shrink-0 place-items-center rounded text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                <ArrowRight className="size-3" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label={`Delete ${node.name}`}
                title="Delete…"
                onClick={(event) => {
                  event.stopPropagation()
                  onDelete(node)
                }}
                className="grid size-6 shrink-0 place-items-center rounded text-text-muted transition-colors hover:bg-status-danger/10 hover:text-status-danger focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                <Trash2 className="size-3" aria-hidden="true" />
              </button>
            </div>
          </div>
        )
      })}
    </div>
  )
}
