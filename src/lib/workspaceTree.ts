import type { TreeNode } from '@/types'

export interface FlatTreeRow {
  node: TreeNode
  depth: number
  parentPath: string | null
}

export const MAX_ENTRY_NAME_LENGTH = 120

const nameCollator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })

const RESERVED_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const ALLOWED_NAME = /^[\p{L}\p{N} _\-.()+@#&!,'-]+$/u

function childrenOf(node: TreeNode): readonly TreeNode[] {
  if (node.kind !== 'folder' || !node.children) {
    return []
  }

  return node.children
}

/** Sorts one level per the workspace contract: folders first, then case-insensitive names. */
export function sortTreeNodes(nodes: readonly TreeNode[]): TreeNode[] {
  return [...nodes]
    .sort((left, right) => {
      if (left.kind !== right.kind) {
        return left.kind === 'folder' ? -1 : 1
      }

      const byName = nameCollator.compare(left.name, right.name)
      return byName !== 0 ? byName : left.path.localeCompare(right.path)
    })
    .map((node) =>
      node.kind === 'folder' ? { ...node, children: sortTreeNodes(childrenOf(node)) } : node,
    )
}

/**
 * Flattens a tree into the rows visible for keyboard navigation and rendering.
 * Children of collapsed folders are omitted; root requests stay visible.
 */
export function flattenTree(
  nodes: readonly TreeNode[],
  expanded: ReadonlySet<string>,
): FlatTreeRow[] {
  const rows: FlatTreeRow[] = []

  function visit(list: readonly TreeNode[], depth: number, parentPath: string | null): void {
    for (const node of sortTreeNodes(list)) {
      rows.push({ node, depth, parentPath })

      if (node.kind === 'folder' && expanded.has(node.path)) {
        visit(childrenOf(node), depth + 1, node.path)
      }
    }
  }

  visit(nodes, 0, null)
  return rows
}

export function findNode(nodes: readonly TreeNode[], path: string): TreeNode | null {
  for (const node of nodes) {
    if (node.path === path) {
      return node
    }

    const match = findNode(childrenOf(node), path)
    if (match) {
      return match
    }
  }

  return null
}

/** Returns the parent folder path, or null when the entry is top-level or missing. */
export function findParentPath(nodes: readonly TreeNode[], path: string): string | null {
  function visit(list: readonly TreeNode[], parent: string | null): string | null {
    for (const node of list) {
      if (node.path === path) {
        return parent
      }

      const match = visit(childrenOf(node), node.path)
      if (match !== null) {
        return match
      }
    }

    return null
  }

  return visit(nodes, null)
}

/**
 * Picks the folder for a new entry: the selected folder, its parent, or the
 * workspace root. A missing selection is treated as a folder created in this
 * session, because empty folders are not part of the scanned tree.
 */
export function folderForSelection(
  nodes: readonly TreeNode[],
  selectedPath: string | null,
): string {
  if (!selectedPath) {
    return ''
  }

  const node = findNode(nodes, selectedPath)
  if (!node) {
    return selectedPath
  }

  if (node.kind === 'folder') {
    return node.path
  }

  return findParentPath(nodes, node.path) ?? ''
}

/** Moves up or down by one visible row; returns null at either edge. */
export function moveSelection(
  rows: readonly FlatTreeRow[],
  currentPath: string | null,
  delta: -1 | 1,
): string | null {
  if (rows.length === 0) {
    return null
  }

  const index = currentPath ? rows.findIndex((row) => row.node.path === currentPath) : -1
  if (index === -1) {
    return rows[0]?.node.path ?? null
  }

  return rows[index + delta]?.node.path ?? null
}

/** Returns the first visible child of a folder, if any. */
export function firstChildPath(rows: readonly FlatTreeRow[], parentPath: string): string | null {
  const index = rows.findIndex((row) => row.node.path === parentPath)
  if (index === -1) {
    return null
  }

  const parent = rows[index]
  const child = rows[index + 1]

  if (!parent || !child || child.depth !== parent.depth + 1) {
    return null
  }

  return child.parentPath === parentPath ? child.node.path : null
}

/** Returns the visible parent row path for a selected row. */
export function parentRowPath(rows: readonly FlatTreeRow[], currentPath: string): string | null {
  return rows.find((row) => row.node.path === currentPath)?.parentPath ?? null
}

/** True when `candidatePath` is the parent itself or lives underneath it. */
export function isPathInside(parentPath: string, candidatePath: string): boolean {
  return candidatePath === parentPath || candidatePath.startsWith(`${parentPath}/`)
}

/** Validates a display name before it becomes a file or folder on disk. */
export function validateEntryName(name: string): string | null {
  if (name.length === 0) {
    return 'Enter a name.'
  }

  if (name.startsWith('.')) {
    return 'Names cannot start with a dot.'
  }

  if (name.length > MAX_ENTRY_NAME_LENGTH) {
    return `Names can be at most ${MAX_ENTRY_NAME_LENGTH} characters.`
  }

  if (name.endsWith(' ')) {
    return 'Names cannot end with a space.'
  }

  if (name.endsWith('.')) {
    return 'Names cannot end with a dot.'
  }

  if (!ALLOWED_NAME.test(name)) {
    return "Use letters, numbers, spaces and - _ . ( ) + @ # & ! , ' only."
  }

  if (RESERVED_DEVICE_NAME.test(name)) {
    return 'This name is reserved by Windows.'
  }

  return null
}
