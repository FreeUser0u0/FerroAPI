import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  EntryChange,
  LoadedRequest,
  RequestFile,
  TreeNode,
  WorkspaceInfo,
  WorkspaceTree,
} from '@/types'
import { useRequestStore } from '@/stores/requestStore'
import { useResponseStore } from '@/stores/responseStore'
import { useSaveStore } from '@/stores/saveStore'
import { useTabsStore } from '@/stores/tabsStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import App from './App'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(),
}))

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
  save: vi.fn(),
}))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)

const ROOT = 'C:\\Dev\\stage2'
const USERS_PATH = 'requests/users.ferro.json'
const ORDERS_PATH = 'requests/orders.ferro.json'
const HEALTH_PATH = 'admin/health.ferro.json'

const workspaceInfo: WorkspaceInfo = {
  root: ROOT,
  name: 'stage2',
  initialized: false,
}

const baseNodes: TreeNode[] = [
  {
    path: 'requests',
    name: 'requests',
    kind: 'folder',
    children: [
      { path: ORDERS_PATH, name: 'orders', kind: 'request' },
      { path: USERS_PATH, name: 'users', kind: 'request' },
    ],
  },
  {
    path: 'admin',
    name: 'admin',
    kind: 'folder',
    children: [{ path: HEALTH_PATH, name: 'health', kind: 'request' }],
  },
]

let currentTree: WorkspaceTree

function makeTree(nodes: TreeNode[] = baseNodes): WorkspaceTree {
  return {
    root: ROOT,
    name: 'stage2',
    nodes,
    requestCount: nodes.reduce((count, node) => count + (node.kind === 'request' ? 1 : 2), 0),
    scannedAt: 1,
  }
}

function treeFor(includeEmpty: boolean): WorkspaceTree {
  if (!includeEmpty) {
    return currentTree
  }

  return {
    ...currentTree,
    nodes: [
      ...currentTree.nodes,
      { path: 'archive', name: 'archive', kind: 'folder', children: [] },
    ],
  }
}

function makeRequest(url: string): RequestFile {
  return {
    version: 1,
    transport: 'http',
    method: 'GET',
    url,
    params: [],
    headers: [],
    auth: { type: 'none' },
    body: { type: 'none' },
  }
}

function requestName(path: string): string {
  const file = path.slice(path.lastIndexOf('/') + 1)
  return file.replace(/\.ferro\.json$/i, '')
}

function makeLoaded(path: string): LoadedRequest {
  const urls: Record<string, string> = {
    [USERS_PATH]: 'https://api.test/users',
    [ORDERS_PATH]: 'https://api.test/orders',
    [HEALTH_PATH]: 'https://api.test/health',
  }

  return {
    path,
    name: requestName(path),
    hash: `hash-${path}`,
    modifiedAt: 1,
    request: makeRequest(urls[path] ?? `https://api.test/${requestName(path)}`),
  }
}

function asRecord(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return {}
  }

  return args as Record<string, unknown>
}

function stringArg(args: unknown, key: string): string {
  const value = asRecord(args)[key]
  return typeof value === 'string' ? value : ''
}

interface BackendOptions {
  rename?: (path: string, name: string) => Promise<EntryChange>
  duplicate?: (path: string, name: string | null) => Promise<EntryChange>
  move?: (path: string, destination: string) => Promise<EntryChange>
  remove?: (path: string) => Promise<void>
}

function installBackend(options: BackendOptions = {}): void {
  invokeMock.mockImplementation((command, args) => {
    switch (command) {
      case 'workspace_restore':
        return Promise.resolve(workspaceInfo)
      case 'workspace_tree':
        return Promise.resolve(treeFor(asRecord(args).includeEmpty === true))
      case 'request_load':
        return Promise.resolve(makeLoaded(stringArg(args, 'path')))
      case 'workspace_rename':
        return options.rename
          ? options.rename(stringArg(args, 'path'), stringArg(args, 'name'))
          : Promise.reject(new Error('Unexpected rename'))
      case 'workspace_duplicate': {
        const name = asRecord(args).name
        return options.duplicate
          ? options.duplicate(stringArg(args, 'path'), typeof name === 'string' ? name : null)
          : Promise.reject(new Error('Unexpected duplicate'))
      }
      case 'workspace_move':
        return options.move
          ? options.move(stringArg(args, 'path'), stringArg(args, 'destination'))
          : Promise.reject(new Error('Unexpected move'))
      case 'entry_delete':
        return options.remove
          ? options.remove(stringArg(args, 'path'))
          : Promise.reject(new Error('Unexpected delete'))
      case 'workspace_close':
        return Promise.resolve(null)
      case 'stream_close_all':
        return Promise.resolve(0)
      default:
        return Promise.reject(new Error(`Unexpected command: ${command}`))
    }
  })
}

async function renderWorkspace(options: BackendOptions = {}): Promise<void> {
  installBackend(options)
  await useWorkspaceStore.getState().restore()
  render(<App />)
}

function expandFolder(name: string): void {
  const folder = screen.getByRole('treeitem', { name })
  if (folder.getAttribute('aria-expanded') !== 'true') {
    fireEvent.click(folder)
  }
}

async function openFile(name: string, url: string): Promise<void> {
  expandFolder('requests')
  fireEvent.click(screen.getByRole('treeitem', { name }))
  await waitFor(() => {
    expect(screen.getByLabelText('Request URL')).toHaveValue(url)
  })
}

function selectedPath(): string | null {
  return useWorkspaceStore.getState().selectedPath
}

describe('workspace tree actions', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    listenMock.mockReset()
    localStorage.clear()
    currentTree = makeTree()

    useWorkspaceStore.getState().reset()
    useWorkspaceStore.setState({ showEmptyFolders: false })
    useTabsStore.getState().reset()
    useRequestStore.getState().reset()
    useResponseStore.getState().reset()
    useSaveStore.getState().reset()
    useUiStore.getState().reset()

    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    )
    listenMock.mockResolvedValue(() => undefined)
  })

  it('renames a request, remaps the open tab and follows the selection', async () => {
    const renamedPath = 'requests/accounts.ferro.json'

    await renderWorkspace({
      rename: async (path, name) => {
        currentTree = makeTree([
          {
            path: 'requests',
            name: 'requests',
            kind: 'folder',
            children: [
              { path: ORDERS_PATH, name: 'orders', kind: 'request' },
              { path: renamedPath, name, kind: 'request' },
            ],
          },
          baseNodes[1] as TreeNode,
        ])

        return {
          from: path,
          to: renamedPath,
          name,
          kind: 'request',
          skippedFiles: 0,
        }
      },
    })
    await openFile('users', 'https://api.test/users')
    expect(selectedPath()).toBe(USERS_PATH)

    fireEvent.click(screen.getByRole('button', { name: 'Rename users' }))
    const dialog = screen.getByRole('dialog', { name: 'Rename request' })
    expect(within(dialog).getByLabelText('Name')).toHaveValue('users')
    fireEvent.change(within(dialog).getByLabelText('Name'), {
      target: { value: 'accounts' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rename' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('workspace_rename', {
        path: USERS_PATH,
        name: 'accounts',
      })
    })
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Rename request' })).not.toBeInTheDocument()
    })

    const tab = useTabsStore.getState().tabs.find((candidate) => candidate.path === renamedPath)
    expect(tab?.name).toBe('accounts')
    expect(selectedPath()).toBe(renamedPath)
    expect(await screen.findByRole('tab', { name: 'accounts' })).toBeInTheDocument()
    expect(screen.getByText('Renamed to accounts')).toBeInTheDocument()
  })

  it('duplicates a folder, selects the copy and reports skipped files', async () => {
    const copyPath = 'requests copy'

    await renderWorkspace({
      duplicate: async (path, name) => {
        currentTree = makeTree([
          ...currentTree.nodes,
          {
            path: copyPath,
            name: copyPath,
            kind: 'folder',
            children: [{ path: `${copyPath}/users.ferro.json`, name: 'users', kind: 'request' }],
          },
        ])

        return {
          from: path,
          to: copyPath,
          name: name ?? copyPath,
          kind: 'folder',
          skippedFiles: 2,
        }
      },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Duplicate requests' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('workspace_duplicate', {
        path: 'requests',
        name: null,
      })
    })
    await waitFor(() => {
      expect(selectedPath()).toBe(copyPath)
    })

    expect(await screen.findByRole('treeitem', { name: 'requests copy' })).toBeInTheDocument()
    expect(screen.getByText('Created requests copy (2 other files skipped)')).toBeInTheDocument()
  })

  it('moves a request through the folder dialog and remaps its tab', async () => {
    const movedPath = 'admin/users.ferro.json'

    await renderWorkspace({
      move: async (path) => {
        currentTree = makeTree([
          {
            path: 'requests',
            name: 'requests',
            kind: 'folder',
            children: [{ path: ORDERS_PATH, name: 'orders', kind: 'request' }],
          },
          {
            path: 'admin',
            name: 'admin',
            kind: 'folder',
            children: [
              { path: HEALTH_PATH, name: 'health', kind: 'request' },
              { path: movedPath, name: 'users', kind: 'request' },
            ],
          },
        ])

        return {
          from: path,
          to: movedPath,
          name: 'users',
          kind: 'request',
          skippedFiles: 0,
        }
      },
    })
    await openFile('users', 'https://api.test/users')

    fireEvent.click(screen.getByRole('button', { name: 'Move users' }))
    const dialog = screen.getByRole('dialog', { name: 'Move request' })
    expect(within(dialog).queryByRole('radio', { name: 'requests' })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('radio', { name: 'Workspace root' })).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('radio', { name: 'admin' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move here' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('workspace_move', {
        path: USERS_PATH,
        destination: 'admin',
      })
    })
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Move request' })).not.toBeInTheDocument()
    })

    const tab = useTabsStore.getState().tabs.find((candidate) => candidate.path === movedPath)
    expect(tab?.name).toBe('users')
    expect(selectedPath()).toBe(movedPath)
    expect(screen.getByText('Moved users')).toBeInTheDocument()
  })

  it('does not offer the moved folder or its descendants as destinations', async () => {
    currentTree = makeTree([
      {
        path: 'requests',
        name: 'requests',
        kind: 'folder',
        children: [
          { path: ORDERS_PATH, name: 'orders', kind: 'request' },
          {
            path: 'requests/nested',
            name: 'nested',
            kind: 'folder',
            children: [{ path: 'requests/nested/deep.ferro.json', name: 'deep', kind: 'request' }],
          },
        ],
      },
      baseNodes[1] as TreeNode,
    ])

    await renderWorkspace()
    fireEvent.click(screen.getByRole('button', { name: 'Move requests' }))

    const dialog = screen.getByRole('dialog', { name: 'Move folder' })
    expect(within(dialog).queryByRole('radio', { name: 'requests' })).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('radio', { name: 'nested' })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('radio', { name: 'admin' })).toBeInTheDocument()
    expect(within(dialog).queryByRole('radio', { name: 'Workspace root' })).not.toBeInTheDocument()
  })

  it('deletes a request, closes its tab and selects the parent folder', async () => {
    await renderWorkspace({
      remove: async () => {
        currentTree = makeTree([
          {
            path: 'requests',
            name: 'requests',
            kind: 'folder',
            children: [{ path: ORDERS_PATH, name: 'orders', kind: 'request' }],
          },
          baseNodes[1] as TreeNode,
        ])
      },
    })
    await openFile('users', 'https://api.test/users')

    fireEvent.click(screen.getByRole('button', { name: 'Delete users' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Delete request?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('entry_delete', { path: USERS_PATH })
    })
    await waitFor(() => {
      expect(screen.queryByRole('tab', { name: 'users' })).not.toBeInTheDocument()
    })

    expect(useTabsStore.getState().tabs.every((tab) => tab.path === null)).toBe(true)
    expect(selectedPath()).toBe('requests')
    expect(screen.getByText('Moved users to the Recycle Bin')).toBeInTheDocument()
    expect(screen.queryByRole('treeitem', { name: 'users' })).not.toBeInTheDocument()
  })

  it('toggles and remembers empty-folder visibility', async () => {
    await renderWorkspace()

    expect(screen.queryByRole('treeitem', { name: 'archive' })).not.toBeInTheDocument()
    const showButton = screen.getByRole('button', { name: 'Show empty folders' })
    expect(showButton).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(showButton)

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('workspace_tree', { includeEmpty: true })
    })
    expect(await screen.findByRole('treeitem', { name: 'archive' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Hide empty folders' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(localStorage.getItem('ferroapi.workspace.showEmptyFolders')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: 'Hide empty folders' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('workspace_tree', { includeEmpty: false })
    })
    await waitFor(() => {
      expect(screen.queryByRole('treeitem', { name: 'archive' })).not.toBeInTheDocument()
    })
    expect(localStorage.getItem('ferroapi.workspace.showEmptyFolders')).toBe('false')
  })
})
