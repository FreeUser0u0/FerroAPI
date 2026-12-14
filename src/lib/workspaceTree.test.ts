import { describe, expect, it } from 'vitest'
import type { TreeNode } from '@/types'
import {
  findNode,
  findParentPath,
  firstChildPath,
  flattenTree,
  folderForSelection,
  isPathInside,
  moveSelection,
  parentRowPath,
  sortTreeNodes,
  validateEntryName,
} from './workspaceTree'

const tree: TreeNode[] = [
  {
    path: 'b-folder',
    name: 'beta',
    kind: 'folder',
    children: [{ path: 'b-folder/users.ferro.json', name: 'users', kind: 'request' }],
  },
  {
    path: 'a-folder',
    name: 'Alpha',
    kind: 'folder',
    children: [
      { path: 'a-folder/ping.ferro.json', name: 'ping', kind: 'request' },
      {
        path: 'a-folder/nested',
        name: 'nested',
        kind: 'folder',
        children: [{ path: 'a-folder/nested/deep.ferro.json', name: 'deep', kind: 'request' }],
      },
    ],
  },
  { path: 'zeta.ferro.json', name: 'zeta', kind: 'request' },
  { path: 'alpha.ferro.json', name: 'alpha', kind: 'request' },
]

describe('workspaceTree', () => {
  it('sorts folders first and names case-insensitively at every level', () => {
    const sorted = sortTreeNodes(tree)

    expect(sorted.map((node) => node.name)).toEqual(['Alpha', 'beta', 'alpha', 'zeta'])
    expect(sorted[0]?.children?.map((node) => node.name)).toEqual(['nested', 'ping'])
    expect(sorted[1]?.children?.map((node) => node.name)).toEqual(['users'])
  })

  it('flattens only expanded folders while keeping root rows visible', () => {
    const collapsed = flattenTree(tree, new Set())
    expect(collapsed.map((row) => row.node.path)).toEqual([
      'a-folder',
      'b-folder',
      'alpha.ferro.json',
      'zeta.ferro.json',
    ])
    expect(collapsed[0]?.depth).toBe(0)
    expect(collapsed[0]?.parentPath).toBeNull()

    const expanded = flattenTree(tree, new Set(['a-folder', 'a-folder/nested']))
    expect(expanded.map((row) => row.node.path)).toEqual([
      'a-folder',
      'a-folder/nested',
      'a-folder/nested/deep.ferro.json',
      'a-folder/ping.ferro.json',
      'b-folder',
      'alpha.ferro.json',
      'zeta.ferro.json',
    ])
    expect(expanded[2]?.depth).toBe(2)
    expect(expanded[2]?.parentPath).toBe('a-folder/nested')
  })

  it('finds nodes, parents and the folder used for a new entry', () => {
    expect(findNode(tree, 'a-folder/nested/deep.ferro.json')?.name).toBe('deep')
    expect(findNode(tree, 'missing')).toBeNull()
    expect(findParentPath(tree, 'a-folder/nested/deep.ferro.json')).toBe('a-folder/nested')
    expect(findParentPath(tree, 'a-folder')).toBeNull()

    expect(folderForSelection(tree, null)).toBe('')
    expect(folderForSelection(tree, 'a-folder')).toBe('a-folder')
    expect(folderForSelection(tree, 'a-folder/nested/deep.ferro.json')).toBe('a-folder/nested')
    expect(folderForSelection(tree, 'new-empty-folder')).toBe('new-empty-folder')
  })

  it('moves selection through visible rows and parents', () => {
    const rows = flattenTree(tree, new Set(['a-folder']))
    const paths = rows.map((row) => row.node.path)

    expect(moveSelection(rows, paths[0] ?? null, 1)).toBe(paths[1])
    expect(moveSelection(rows, paths[0] ?? null, -1)).toBeNull()
    expect(moveSelection(rows, paths[paths.length - 1] ?? null, 1)).toBeNull()
    expect(moveSelection(rows, 'not-visible', 1)).toBe(paths[0])

    expect(firstChildPath(rows, 'a-folder')).toBe('a-folder/nested')
    expect(firstChildPath(rows, 'a-folder/nested')).toBeNull()
    expect(firstChildPath(rows, 'missing')).toBeNull()

    expect(parentRowPath(rows, 'a-folder/nested')).toBe('a-folder')
    expect(parentRowPath(rows, 'a-folder')).toBeNull()
  })

  it('matches a path and everything underneath it', () => {
    expect(isPathInside('requests', 'requests')).toBe(true)
    expect(isPathInside('requests', 'requests/users.ferro.json')).toBe(true)
    expect(isPathInside('requests', 'requests-old/users.ferro.json')).toBe(false)
    expect(isPathInside('requests/users.ferro.json', 'requests/users.ferro.json')).toBe(true)
  })

  it('validates names against the workspace naming rules', () => {
    expect(validateEntryName('users list (v2)+prod')).toBeNull()
    expect(validateEntryName('نام درخواست')).toBeNull()
    expect(validateEntryName('')).toBe('Enter a name.')
    expect(validateEntryName('.hidden')).toContain('dot')
    expect(validateEntryName('a'.repeat(121))).toContain('120')
    expect(validateEntryName(' leading')).toBeNull()
    expect(validateEntryName('trailing ')).toContain('space')
    expect(validateEntryName('trailing.')).toContain('dot')
    expect(validateEntryName('bad/name')).toContain('Use letters')
    expect(validateEntryName('bad:name')).toContain('Use letters')
    expect(validateEntryName('CON')).toContain('reserved')
    expect(validateEntryName('com3.ferro.json')).toContain('reserved')
  })
})
