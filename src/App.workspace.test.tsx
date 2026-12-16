import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ChangeEvent } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  LoadedRequest,
  RequestFile,
  SavedRequest,
  WorkspaceChangedEvent,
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

vi.mock('@/components/request/CodeEditor', async () => {
  const React = await import('react')

  return {
    CodeEditor: (props: {
      value: string
      onChange?: (value: string) => void
      readOnly?: boolean
      ariaLabel?: string
    }) =>
      React.createElement('textarea', {
        'aria-label': props.ariaLabel ?? 'Code editor',
        readOnly: props.readOnly,
        value: props.value,
        onChange: (event: ChangeEvent<HTMLTextAreaElement>) => props.onChange?.(event.target.value),
      }),
  }
})

const invokeMock = vi.mocked(invoke)
const openMock = vi.mocked(open)
const listenMock = vi.mocked(listen)

type ChangeHandler = (event: { payload: WorkspaceChangedEvent }) => void

let changeHandler: ChangeHandler | null = null

const ROOT = 'C:\\Dev\\demo'
const REQUEST_PATH = 'requests/users.ferro.json'
const SAVED_HASH = 'hash-2'

const workspaceInfo: WorkspaceInfo = {
  root: ROOT,
  name: 'demo',
  initialized: false,
}

const workspaceTree: WorkspaceTree = {
  root: ROOT,
  name: 'demo',
  scannedAt: 1,
  requestCount: 1,
  nodes: [
    {
      path: 'requests',
      name: 'requests',
      kind: 'folder',
      children: [{ path: REQUEST_PATH, name: 'users', kind: 'request' }],
    },
  ],
}

interface SaveArgs {
  path: string
  request: RequestFile
  baseHash: string
  force: boolean
}

interface BackendOptions {
  load?: (path: string) => Promise<LoadedRequest>
  save?: (args: SaveArgs) => Promise<SavedRequest>
  remove?: (path: string) => Promise<void>
}

function makeRequest(url = 'https://api.test/users'): RequestFile {
  return {
    version: 1,
    method: 'GET',
    url,
    params: [],
    headers: [],
    auth: { type: 'none' },
    body: { type: 'none' },
  }
}

function makeLoaded(url = 'https://api.test/users', hash = 'hash-1'): LoadedRequest {
  return {
    path: REQUEST_PATH,
    name: 'users',
    hash,
    modifiedAt: 1,
    request: makeRequest(url),
  }
}

function makeSaved(hash = SAVED_HASH): SavedRequest {
  return {
    path: REQUEST_PATH,
    name: 'users',
    hash,
    modifiedAt: 2,
    created: false,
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

function requestArg(args: unknown): RequestFile {
  const value = asRecord(args).request
  if (typeof value === 'object' && value !== null) {
    return value as RequestFile
  }

  return makeRequest('')
}

function installBackend(options: BackendOptions = {}): void {
  invokeMock.mockImplementation((command, args) => {
    switch (command) {
      case 'workspace_restore':
      case 'workspace_open':
        return Promise.resolve(workspaceInfo)
      case 'workspace_close':
        return Promise.resolve(null)
      case 'workspace_tree':
        return Promise.resolve(workspaceTree)
      case 'request_load':
        return options.load ? options.load(stringArg(args, 'path')) : Promise.resolve(makeLoaded())
      case 'request_save':
        return options.save
          ? options.save({
              path: stringArg(args, 'path'),
              request: requestArg(args),
              baseHash: stringArg(args, 'baseHash'),
              force: asRecord(args).force === true,
            })
          : Promise.resolve(makeSaved())
      case 'workspace_create_request':
        return Promise.resolve(makeSaved())
      case 'workspace_create_folder':
        return Promise.resolve({ path: 'new-folder', name: 'new-folder' })
      case 'entry_delete':
        return options.remove ? options.remove(stringArg(args, 'path')) : Promise.resolve()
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

async function openUsersTab(): Promise<void> {
  fireEvent.click(screen.getByRole('treeitem', { name: 'requests' }))
  fireEvent.click(screen.getByRole('treeitem', { name: 'users' }))
  await waitFor(() => {
    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/users')
  })
}

function fireWorkspaceChange(paths: string[]): void {
  const handler = changeHandler
  if (!handler) {
    throw new Error('The workspace watcher was not subscribed')
  }

  act(() => {
    handler({ payload: { paths } })
  })
}

function commandCalls(command: string): number {
  return invokeMock.mock.calls.filter(([name]) => name === command).length
}

class ResizeObserverMock {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

describe('workspace UI', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    openMock.mockReset()
    listenMock.mockReset()
    changeHandler = null

    useWorkspaceStore.getState().reset()
    useTabsStore.getState().reset()
    useRequestStore.getState().reset()
    useResponseStore.getState().reset()
    useSaveStore.getState().reset()
    useUiStore.getState().reset()

    vi.stubGlobal('ResizeObserver', ResizeObserverMock)
    listenMock.mockImplementation((event, handler) => {
      if (event === 'workspace:changed') {
        changeHandler = handler as unknown as ChangeHandler
      }
      return Promise.resolve(() => undefined)
    })
  })

  it('restores the workspace tree and opens a request into a tab', async () => {
    await renderWorkspace()

    expect(invokeMock).toHaveBeenCalledWith('workspace_restore', undefined)
    expect(screen.getByText('requests')).toBeInTheDocument()

    await openUsersTab()

    expect(invokeMock).toHaveBeenCalledWith('request_load', { path: REQUEST_PATH })
    expect(await screen.findByRole('tab', { name: 'users' })).toBeInTheDocument()
    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/users')
    expect(screen.getByText(REQUEST_PATH)).toBeInTheDocument()
    expect(commandCalls('workspace_tree')).toBeGreaterThan(0)
  })

  it('opens a workspace through the native folder dialog', async () => {
    installBackend()
    openMock.mockResolvedValue(ROOT)
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: 'Open workspace' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('workspace_open', { path: ROOT })
    })
    expect(openMock).toHaveBeenCalledWith(
      expect.objectContaining({ directory: true, multiple: false }),
    )
    expect(await screen.findByText('requests')).toBeInTheDocument()
    expect(invokeMock).toHaveBeenCalledWith('workspace_tree', { includeEmpty: false })
  })

  it('saves the active draft with Ctrl+S using the exact request_save arguments', async () => {
    await renderWorkspace()
    await openUsersTab()

    fireEvent.change(screen.getByLabelText('Request URL'), {
      target: { value: 'https://api.test/users?page=2' },
    })
    fireEvent.keyDown(window, { key: 's', ctrlKey: true })

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('request_save', {
        path: REQUEST_PATH,
        request: {
          version: 1,
          method: 'GET',
          url: 'https://api.test/users',
          params: [{ key: 'page', value: '2', enabled: true }],
          headers: [],
          auth: { type: 'none' },
          body: { type: 'none' },
        },
        baseHash: 'hash-1',
        force: false,
      })
    })

    expect(await screen.findByText('Saved users')).toBeInTheDocument()
  })

  it('shows the conflict dialog and overwrites with force on request', async () => {
    const saveCalls: SaveArgs[] = []
    const save = async (args: SaveArgs): Promise<SavedRequest> => {
      saveCalls.push(args)
      if (!args.force) {
        throw { code: 'CONFLICT', message: 'File changed on disk since it was loaded' }
      }

      return makeSaved()
    }

    await renderWorkspace({ save })
    await openUsersTab()

    fireEvent.keyDown(window, { key: 's', ctrlKey: true })

    const dialog = await screen.findByRole('dialog', { name: 'File changed on disk' })
    expect(dialog).toBeInTheDocument()
    expect(saveCalls).toHaveLength(1)
    expect(saveCalls[0]?.force).toBe(false)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Overwrite' }))

    await waitFor(() => {
      expect(saveCalls).toHaveLength(2)
    })
    expect(saveCalls[1]?.force).toBe(true)
    expect(saveCalls[1]?.path).toBe(REQUEST_PATH)
    expect(saveCalls[1]?.baseHash).toBe('hash-1')
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'File changed on disk' })).not.toBeInTheDocument()
    })
  })

  it('refreshes the tree and silently reloads a clean tab after workspace:changed', async () => {
    let loadCount = 0
    const load = async (): Promise<LoadedRequest> => {
      loadCount += 1
      return loadCount === 1
        ? makeLoaded()
        : makeLoaded('https://api.test/users/updated', 'hash-updated')
    }

    await renderWorkspace({ load })
    await openUsersTab()
    const treeCallsBefore = commandCalls('workspace_tree')

    fireWorkspaceChange([REQUEST_PATH])

    await waitFor(
      () => {
        expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/users/updated')
      },
      { timeout: 2000 },
    )
    expect(loadCount).toBe(2)
    expect(commandCalls('workspace_tree')).toBeGreaterThan(treeCallsBefore)
    expect(screen.queryByText('This file changed on disk')).not.toBeInTheDocument()
  })

  it('keeps a dirty tab and shows an external-change banner', async () => {
    let loadCount = 0
    const load = async (): Promise<LoadedRequest> => {
      loadCount += 1
      return loadCount === 1
        ? makeLoaded()
        : makeLoaded('https://api.test/users/updated', 'hash-updated')
    }

    await renderWorkspace({ load })
    await openUsersTab()

    fireEvent.change(screen.getByLabelText('Request URL'), {
      target: { value: 'https://api.test/users/edited' },
    })
    fireWorkspaceChange([REQUEST_PATH])

    expect(
      await screen.findByText('This file changed on disk', undefined, { timeout: 2000 }),
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/users/edited')
    expect(loadCount).toBe(2)
  })

  it('shows the deleted banner, keeps the draft and reports NOT_FOUND on save', async () => {
    let loadCount = 0
    const load = async (): Promise<LoadedRequest> => {
      loadCount += 1
      if (loadCount > 1) {
        throw { code: 'NOT_FOUND', message: 'Request file not found' }
      }

      return makeLoaded()
    }
    const save = async (): Promise<SavedRequest> => {
      throw { code: 'NOT_FOUND', message: 'Request file not found' }
    }

    await renderWorkspace({ load, save })
    await openUsersTab()
    fireEvent.change(screen.getByLabelText('Request URL'), {
      target: { value: 'https://api.test/users/kept' },
    })
    fireWorkspaceChange([REQUEST_PATH])

    expect(
      await screen.findByText('File was deleted', undefined, { timeout: 2000 }),
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/users/kept')

    fireEvent.click(screen.getByRole('button', { name: 'Save anyway' }))

    expect(
      await screen.findByText('NOT_FOUND: Request file not found', undefined, { timeout: 2000 }),
    ).toBeInTheDocument()
  })

  it('confirms deletion and calls entry_delete', async () => {
    await renderWorkspace()
    fireEvent.click(screen.getByRole('treeitem', { name: 'requests' }))

    fireEvent.click(screen.getByRole('button', { name: 'Delete users' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Delete request?' })
    expect(dialog).toHaveTextContent('Recycle Bin')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('entry_delete', { path: REQUEST_PATH })
    })
  })

  it('closes every tab under a deleted folder', async () => {
    await renderWorkspace()
    await openUsersTab()

    fireEvent.click(screen.getByRole('button', { name: 'Delete requests' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Delete folder?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(screen.queryByRole('tab', { name: 'users' })).not.toBeInTheDocument()
    })
    expect(screen.getByRole('tab', { name: 'Untitled' })).toBeInTheDocument()
  })

  it('asks before closing a dirty tab and leaves a scratch tab behind', async () => {
    await renderWorkspace()
    await openUsersTab()

    fireEvent.change(screen.getByLabelText('Request URL'), {
      target: { value: 'https://api.test/users/edited' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Close users' }))

    const dialog = screen.getByRole('alertdialog', { name: 'Close dirty tab?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('tab', { name: 'users' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Close users' }))
    const confirm = screen.getByRole('alertdialog', { name: 'Close dirty tab?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Close tab' }))

    await waitFor(() => {
      expect(screen.queryByRole('tab', { name: 'users' })).not.toBeInTheDocument()
    })
    expect(screen.getByRole('tab', { name: 'Untitled' })).toBeInTheDocument()
    expect(screen.getByLabelText('Request URL')).toHaveValue('')
  })

  it('closes the workspace file tabs and leaves a scratch tab', async () => {
    await renderWorkspace()
    await openUsersTab()

    fireEvent.click(screen.getByRole('button', { name: 'Close workspace' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('workspace_close', undefined)
    })
    await waitFor(() => {
      expect(screen.queryByRole('tab', { name: 'users' })).not.toBeInTheDocument()
    })
    expect(screen.getByRole('tab', { name: 'Untitled' })).toBeInTheDocument()
    expect(screen.getByText('No workspace open')).toBeInTheDocument()
    expect(screen.getByLabelText('Request URL')).toHaveValue('')
  })

  it('refuses to close the workspace while a file tab is dirty', async () => {
    await renderWorkspace()
    await openUsersTab()

    fireEvent.change(screen.getByLabelText('Request URL'), {
      target: { value: 'https://api.test/users/edited' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Close workspace' }))

    expect(
      await screen.findByText('Save or close unsaved file tabs before closing the workspace'),
    ).toBeInTheDocument()
    expect(invokeMock).not.toHaveBeenCalledWith('workspace_close', undefined)
    expect(screen.getByRole('tab', { name: 'users' })).toBeInTheDocument()
    expect(screen.getByText('requests')).toBeInTheDocument()
  })

  it('shows a toast and avoids IPC when saving a scratch tab without a workspace', async () => {
    render(<App />)

    fireEvent.keyDown(window, { key: 's', ctrlKey: true })

    expect(await screen.findByText('Open a workspace to save requests')).toBeInTheDocument()
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('creates a scratch request after prompting for a name', async () => {
    await renderWorkspace()

    fireEvent.keyDown(window, { key: 's', ctrlKey: true })

    const dialog = await screen.findByRole('dialog', { name: 'Save request' })
    fireEvent.change(within(dialog).getByLabelText('Name'), {
      target: { value: 'new-users' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('workspace_create_request', {
        folder: '',
        name: 'new-users',
        request: { ...makeRequest(''), transport: 'http' },
      })
    })
    expect(await screen.findByText('Created users')).toBeInTheDocument()
  })

  it('coalesces repeated workspace:changed events into one reconcile', async () => {
    await renderWorkspace()
    await openUsersTab()
    const loadCallsBefore = commandCalls('request_load')

    fireWorkspaceChange([REQUEST_PATH])
    fireWorkspaceChange([REQUEST_PATH])
    fireWorkspaceChange([REQUEST_PATH])

    await waitFor(
      () => {
        expect(commandCalls('request_load')).toBe(loadCallsBefore + 1)
      },
      { timeout: 2000 },
    )

    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(commandCalls('request_load')).toBe(loadCallsBefore + 1)
  })
})
