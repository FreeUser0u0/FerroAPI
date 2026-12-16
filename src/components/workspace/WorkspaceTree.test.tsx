import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { TreeNode } from '@/types'
import { WorkspaceTree } from './WorkspaceTree'

const nodes: TreeNode[] = [
  {
    path: 'requests',
    name: 'requests',
    kind: 'folder',
    children: [{ path: 'requests/users.ferro.json', name: 'users', kind: 'request' }],
  },
  { path: 'admin', name: 'admin', kind: 'folder', children: [] },
]

function renderTree() {
  const props = {
    nodes,
    selectedPath: null,
    onSelect: vi.fn(),
    onOpen: vi.fn(),
    onRename: vi.fn(),
    onDuplicate: vi.fn(),
    onMove: vi.fn(),
    onDelete: vi.fn(),
  }

  render(<WorkspaceTree {...props} />)
  return props
}

function rowIcon(name: string): Element | null {
  return screen.getByRole('treeitem', { name }).querySelector('svg[data-icon]')
}

describe('WorkspaceTree icons', () => {
  it('shows folder icons and switches to folder-open when expanded', () => {
    renderTree()

    const requests = screen.getByRole('treeitem', { name: 'requests' })
    expect(rowIcon('requests')).toHaveAttribute('data-icon', 'folder')
    expect(rowIcon('requests')).toHaveAttribute('aria-hidden', 'true')
    expect(requests).toHaveAttribute('aria-expanded', 'false')
    expect(rowIcon('admin')).toHaveAttribute('data-icon', 'folder')

    fireEvent.click(requests)

    expect(requests).toHaveAttribute('aria-expanded', 'true')
    expect(rowIcon('requests')).toHaveAttribute('data-icon', 'folder-open')
    expect(rowIcon('admin')).toHaveAttribute('data-icon', 'folder')
  })

  it('shows the request icon without changing accessible names or opening behavior', () => {
    const props = renderTree()

    fireEvent.click(screen.getByRole('treeitem', { name: 'requests' }))

    const users = screen.getByRole('treeitem', { name: 'users' })
    expect(rowIcon('users')).toHaveAttribute('data-icon', 'request')
    expect(rowIcon('users')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.queryByRole('img')).not.toBeInTheDocument()

    fireEvent.click(users)
    expect(props.onOpen).toHaveBeenCalledWith('requests/users.ferro.json')
  })
})
