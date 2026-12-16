import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ChangeEvent } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  CreatedFolder,
  HttpResponseMeta,
  LoadedRequest,
  RequestFile,
  SavedRequest,
  WorkspaceChangedEvent,
  WorkspaceInfo,
  WorkspaceTree,
} from '@/types'
import { createEmptyRequest, useRequestStore } from '@/stores/requestStore'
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

const ROOT = 'C:\\Dev\\qa'
const REQUESTS_FOLDER = 'requests'
const USERS_PATH = 'requests/users.ferro.json'
const ORDERS_PATH = 'requests/orders.ferro.json'

const workspaceInfo: WorkspaceInfo = {
  root: ROOT,
  name: 'qa',
  initialized: false,
}

const workspaceTree: WorkspaceTree = {
  root: ROOT,
  name: 'qa',
  scannedAt: 1,
  requestCount: 2,
  nodes: [
    {
      path: REQUESTS_FOLDER,
      name: REQUESTS_FOLDER,
      kind: 'folder',
      children: [
        { path: ORDERS_PATH, name: 'orders', kind: 'request' },
        { path: USERS_PATH, name: 'users', kind: 'request' },
      ],
    },
  ],
}

interface SaveArgs {
  path: string
  request: RequestFile
  baseHash: string
  force: boolean
}

interface CreateRequestArgs {
  folder: string
  name: string
  request: RequestFile
}

interface CreateFolderArgs {
  parent: string
  name: string
}

interface BackendOptions {
  tree?: WorkspaceTree
  load?: (path: string) => Promise<LoadedRequest>
  save?: (args: SaveArgs) => Promise<SavedRequest>
  remove?: (path: string) => Promise<void>
  createRequest?: (args: CreateRequestArgs) => Promise<SavedRequest>
  createFolder?: (args: CreateFolderArgs) => Promise<CreatedFolder>
  openWorkspace?: (path: string) => Promise<WorkspaceInfo>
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

function requestName(path: string): string {
  const segments = path.split('/')
  const file = segments.pop() ?? path
  return file.replace(/\.ferro\.json$/i, '')
}

function makeLoaded(path: string, url: string, hash: string): LoadedRequest {
  return {
    path,
    name: requestName(path),
    hash,
    modifiedAt: 1,
    request: makeRequest(url),
  }
}

function defaultLoaded(path: string): LoadedRequest {
  const urls: Record<string, string> = {
    [USERS_PATH]: 'https://api.test/users',
    [ORDERS_PATH]: 'https://api.test/orders',
  }
  const name = requestName(path)
  return makeLoaded(path, urls[path] ?? `https://api.test/${name}`, `hash-${name}`)
}

function makeSaved(path: string, hash: string): SavedRequest {
  return {
    path,
    name: requestName(path),
    hash,
    modifiedAt: 2,
    created: false,
  }
}

function makeResponseMeta(): HttpResponseMeta {
  return {
    requestId: 'qa-request-id',
    status: 200,
    statusText: 'OK',
    httpVersion: 'HTTP/1.1',
    headers: [{ name: 'content-type', value: 'text/plain' }],
    url: 'https://api.test/orders',
    finalUrl: 'https://api.test/orders',
    redirected: false,
    timing: { ttfbMs: 10, totalMs: 20 },
    size: { bodyBytes: 2, headersBytes: 20 },
    contentType: 'text/plain',
    body: {
      kind: 'text',
      encoding: 'utf8',
      preview: 'ok',
      previewTruncated: false,
      totalBytes: 2,
    },
    receivedAt: 1_700_000_000_000,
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
        return Promise.resolve(workspaceInfo)
      case 'workspace_open': {
        const path = stringArg(args, 'path')
        return options.openWorkspace ? options.openWorkspace(path) : Promise.resolve(workspaceInfo)
      }
      case 'workspace_close':
        return Promise.resolve(null)
      case 'workspace_tree':
        return Promise.resolve(options.tree ?? workspaceTree)
      case 'request_load': {
        const path = stringArg(args, 'path')
        return options.load ? options.load(path) : Promise.resolve(defaultLoaded(path))
      }
      case 'request_save':
        return options.save
          ? options.save({
              path: stringArg(args, 'path'),
              request: requestArg(args),
              baseHash: stringArg(args, 'baseHash'),
              force: asRecord(args).force === true,
            })
          : Promise.resolve(makeSaved(stringArg(args, 'path'), 'hash-saved'))
      case 'workspace_create_request': {
        const folder = stringArg(args, 'folder')
        const name = stringArg(args, 'name')
        const path = folder === '' ? `${name}.ferro.json` : `${folder}/${name}.ferro.json`
        return options.createRequest
          ? options.createRequest({ folder, name, request: requestArg(args) })
          : Promise.resolve(makeSaved(path, 'hash-created'))
      }
      case 'workspace_create_folder': {
        const parent = stringArg(args, 'parent')
        const name = stringArg(args, 'name')
        const path = parent === '' ? name : `${parent}/${name}`
        return options.createFolder
          ? options.createFolder({ parent, name })
          : Promise.resolve({ path, name })
      }
      case 'entry_delete':
        return options.remove ? options.remove(stringArg(args, 'path')) : Promise.resolve()
      case 'http_send':
        return Promise.resolve(makeResponseMeta())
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

function openTabs() {
  return within(screen.getByRole('tablist', { name: 'Open request tabs' }))
}

function expandRequestsFolder(): void {
  const folder = screen.getByRole('treeitem', { name: REQUESTS_FOLDER })
  if (folder.getAttribute('aria-expanded') !== 'true') {
    fireEvent.click(folder)
  }
}

async function openFileTab(name: string): Promise<void> {
  expandRequestsFolder()
  fireEvent.click(screen.getByRole('treeitem', { name }))
  await waitFor(() => {
    expect(useTabsStore.getState().tabs.some((tab) => tab.name === name && tab.path !== null)).toBe(
      true,
    )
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

describe('workspace UI QA', () => {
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

  it('creates a folder and a request through the dialogs and opens the request', async () => {
    const createRequestCalls: CreateRequestArgs[] = []
    installBackend({
      createFolder: async (args) => ({ path: args.name, name: args.name }),
      createRequest: async (args) => {
        createRequestCalls.push(args)
        return makeSaved(`${args.folder}/${args.name}.ferro.json`, 'hash-created')
      },
    })
    await useWorkspaceStore.getState().restore()
    render(<App />)

    fireEvent.click(screen.getByRole('button', { name: 'New folder' }))
    const folderDialog = screen.getByRole('dialog', { name: 'New folder' })
    fireEvent.change(within(folderDialog).getByLabelText('Name'), {
      target: { value: 'qa-folder' },
    })
    fireEvent.click(within(folderDialog).getByRole('button', { name: 'Create folder' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('workspace_create_folder', {
        parent: '',
        name: 'qa-folder',
      })
    })
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'New folder' })).not.toBeInTheDocument()
    })
    expect(useWorkspaceStore.getState().selectedPath).toBe('qa-folder')

    fireEvent.click(screen.getByRole('button', { name: 'New request' }))
    const requestDialog = screen.getByRole('dialog', { name: 'New request' })
    fireEvent.change(within(requestDialog).getByLabelText('Name'), {
      target: { value: 'new-users' },
    })
    fireEvent.click(within(requestDialog).getByRole('button', { name: 'Create request' }))

    expect(await screen.findByRole('tab', { name: 'new-users' })).toBeInTheDocument()
    await waitFor(() => {
      expect(createRequestCalls).toEqual([
        { folder: 'qa-folder', name: 'new-users', request: createEmptyRequest() },
      ])
    })
    expect(invokeMock).toHaveBeenCalledWith('request_load', {
      path: 'qa-folder/new-users.ferro.json',
    })
    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/new-users')
    expect(useTabsStore.getState().tabs.find((tab) => tab.name === 'new-users')?.path).toBe(
      'qa-folder/new-users.ferro.json',
    )
  })

  it('reloads a conflicting file, replaces the draft and updates the baseline hash', async () => {
    let loadCount = 0
    const load = async (): Promise<LoadedRequest> => {
      loadCount += 1
      return loadCount === 1
        ? makeLoaded(USERS_PATH, 'https://api.test/users', 'hash-1')
        : makeLoaded(USERS_PATH, 'https://api.test/users/reloaded', 'hash-reloaded')
    }
    const saveCalls: SaveArgs[] = []
    const save = async (args: SaveArgs): Promise<SavedRequest> => {
      saveCalls.push(args)
      if (args.baseHash === 'hash-1') {
        throw { code: 'CONFLICT', message: 'File changed on disk since it was loaded' }
      }

      return makeSaved(USERS_PATH, 'hash-3')
    }

    await renderWorkspace({ load, save })
    await openFileTab('users')

    fireEvent.change(screen.getByLabelText('Request URL'), {
      target: { value: 'https://api.test/users/edited' },
    })
    fireEvent.keyDown(window, { key: 's', ctrlKey: true })

    const dialog = await screen.findByRole('dialog', { name: 'File changed on disk' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reload' }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'File changed on disk' })).not.toBeInTheDocument()
    })
    expect(loadCount).toBe(2)
    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/users/reloaded')

    const tab = useTabsStore.getState().tabs.find((candidate) => candidate.path === USERS_PATH)
    expect(tab?.baseHash).toBe('hash-reloaded')
    expect(tab?.draft).toEqual(makeRequest('https://api.test/users/reloaded'))
    expect(tab?.baseline).toEqual(tab?.draft)
    expect(tab?.dirty).toBe(false)
    expect(saveCalls).toHaveLength(1)

    fireEvent.keyDown(window, { key: 's', ctrlKey: true })
    await waitFor(() => {
      expect(saveCalls).toHaveLength(2)
    })
    expect(saveCalls[1]?.baseHash).toBe('hash-reloaded')
    expect(saveCalls[1]?.force).toBe(false)
    expect(saveCalls[1]?.request.url).toBe('https://api.test/users/reloaded')
  })

  it('defers a non-active dirty tab banner and keeps the active response', async () => {
    let usersUrl = 'https://api.test/users'
    let usersHash = 'hash-users-1'
    const load = async (path: string): Promise<LoadedRequest> => {
      if (path === USERS_PATH) {
        return makeLoaded(USERS_PATH, usersUrl, usersHash)
      }

      return makeLoaded(ORDERS_PATH, 'https://api.test/orders', 'hash-orders-1')
    }

    await renderWorkspace({ load })
    await openFileTab('users')
    fireEvent.change(screen.getByLabelText('Request URL'), {
      target: { value: 'https://api.test/users/draft' },
    })

    await openFileTab('orders')
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByLabelText('Status 200 OK')).toBeInTheDocument()

    usersUrl = 'https://api.test/users/external'
    usersHash = 'hash-users-2'
    fireWorkspaceChange([USERS_PATH])

    await waitFor(
      () => {
        const usersTab = useTabsStore
          .getState()
          .tabs.find((candidate) => candidate.path === USERS_PATH)
        expect(usersTab?.externalChange).toBe('modified')
      },
      { timeout: 2000 },
    )
    expect(screen.getByLabelText('Status 200 OK')).toBeInTheDocument()
    expect(useResponseStore.getState().meta).not.toBeNull()
    expect(screen.queryByText('This file changed on disk')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'users' }))
    expect(await screen.findByText('This file changed on disk')).toBeInTheDocument()
    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/users/draft')
  })

  it('shows the deleted banner for a clean tab and keeps the draft on NOT_FOUND', async () => {
    let deleted = false
    const load = async (): Promise<LoadedRequest> => {
      if (deleted) {
        throw { code: 'NOT_FOUND', message: 'Request file not found' }
      }

      return makeLoaded(USERS_PATH, 'https://api.test/users', 'hash-1')
    }
    const save = async (): Promise<SavedRequest> => {
      throw { code: 'NOT_FOUND', message: 'Request file not found' }
    }

    await renderWorkspace({ load, save })
    await openFileTab('users')

    deleted = true
    fireWorkspaceChange([USERS_PATH])

    expect(
      await screen.findByText('File was deleted', undefined, { timeout: 2000 }),
    ).toBeInTheDocument()
    expect(useTabsStore.getState().tabs.some((candidate) => candidate.path === USERS_PATH)).toBe(
      true,
    )
    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/users')

    fireEvent.click(screen.getByRole('button', { name: 'Save anyway' }))

    expect(await screen.findByText('NOT_FOUND: Request file not found')).toBeInTheDocument()
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('request_save', {
        path: USERS_PATH,
        request: makeRequest('https://api.test/users'),
        baseHash: 'hash-1',
        force: true,
      })
    })
    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/users')
    expect(screen.getByText('File was deleted')).toBeInTheDocument()
  })

  it('keeps per-tab drafts, resets responses and leaves one scratch tab', async () => {
    await renderWorkspace()
    await openFileTab('users')
    fireEvent.change(screen.getByLabelText('Request URL'), {
      target: { value: 'https://api.test/users?draft=users' },
    })

    await openFileTab('orders')
    fireEvent.change(screen.getByLabelText('Request URL'), {
      target: { value: 'https://api.test/orders?draft=orders' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByLabelText('Status 200 OK')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'users' }))
    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/users?draft=users')
    expect(screen.queryByLabelText('Status 200 OK')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'orders' }))
    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/orders?draft=orders')
    expect(screen.getByLabelText('Status 200 OK')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Close users' }))
    let dialog = screen.getByRole('alertdialog', { name: 'Close dirty tab?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('tab', { name: 'users' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Close users' }))
    dialog = await screen.findByRole('alertdialog', { name: 'Close dirty tab?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close tab' }))
    await waitFor(() => {
      expect(screen.queryByRole('tab', { name: 'users' })).not.toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Close orders' }))
    dialog = await screen.findByRole('alertdialog', { name: 'Close dirty tab?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close tab' }))
    await waitFor(() => {
      expect(screen.queryByRole('tab', { name: 'orders' })).not.toBeInTheDocument()
    })

    let tabs = useTabsStore.getState().tabs
    expect(tabs).toHaveLength(1)
    expect(tabs[0]?.path).toBeNull()
    expect(tabs[0]?.name).toBe('Untitled')

    fireEvent.click(screen.getByRole('button', { name: 'Close Untitled' }))
    await waitFor(() => {
      expect(openTabs().getAllByRole('tab')).toHaveLength(1)
    })
    tabs = useTabsStore.getState().tabs
    expect(tabs).toHaveLength(1)
    expect(tabs[0]?.path).toBeNull()
    expect(tabs[0]?.name).toBe('Untitled')
  })

  it('does not talk to the filesystem when App renders directly', async () => {
    installBackend()
    render(<App />)

    await act(async () => {
      await Promise.resolve()
    })

    expect(invokeMock).not.toHaveBeenCalled()
    expect(listenMock).toHaveBeenCalledTimes(1)
    expect(listenMock).toHaveBeenCalledWith('stream:event', expect.any(Function))
    expect(openMock).not.toHaveBeenCalled()
  })

  it('closes file tabs on workspace close and keeps scratch drafts', async () => {
    await renderWorkspace()
    await openFileTab('users')

    fireEvent.click(screen.getByRole('button', { name: 'New request tab' }))
    fireEvent.change(screen.getByLabelText('Request URL'), {
      target: { value: 'https://scratch.test/keep' },
    })
    const scratchIds = useTabsStore
      .getState()
      .tabs.filter((tab) => tab.path === null)
      .map((tab) => tab.id)
    expect(scratchIds).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: 'Close workspace' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('workspace_close', undefined)
    })
    await waitFor(() => {
      expect(screen.queryByRole('tab', { name: 'users' })).not.toBeInTheDocument()
    })
    expect(screen.getByText('No workspace open')).toBeInTheDocument()
    expect(openTabs().getAllByRole('tab')).toHaveLength(2)

    const tabs = useTabsStore.getState().tabs
    expect(tabs.map((tab) => tab.id)).toEqual(scratchIds)
    expect(tabs.every((tab) => tab.path === null)).toBe(true)
    expect(screen.getByLabelText('Request URL')).toHaveValue('https://scratch.test/keep')
  })

  it('blocks closing the workspace while a file tab is dirty and keeps scratch tabs', async () => {
    await renderWorkspace()
    await openFileTab('users')
    fireEvent.change(screen.getByLabelText('Request URL'), {
      target: { value: 'https://api.test/users/dirty' },
    })
    const scratchIds = useTabsStore
      .getState()
      .tabs.filter((tab) => tab.path === null)
      .map((tab) => tab.id)

    fireEvent.click(screen.getByRole('button', { name: 'Close workspace' }))

    expect(
      await screen.findByText('Save or close unsaved file tabs before closing the workspace'),
    ).toBeInTheDocument()
    expect(invokeMock).not.toHaveBeenCalledWith('workspace_close', undefined)
    expect(screen.getByRole('tab', { name: 'users' })).toBeInTheDocument()
    expect(screen.getByText(REQUESTS_FOLDER)).toBeInTheDocument()
    expect(
      useTabsStore
        .getState()
        .tabs.filter((tab) => tab.path === null)
        .map((tab) => tab.id),
    ).toEqual(scratchIds)
  })

  it('navigates the tree with the keyboard and exposes the delete button on focus', async () => {
    await renderWorkspace()

    const folder = screen.getByRole('treeitem', { name: REQUESTS_FOLDER })
    folder.focus()
    fireEvent.keyDown(folder, { key: 'ArrowRight' })
    await waitFor(() => {
      expect(folder).toHaveAttribute('aria-expanded', 'true')
    })

    fireEvent.keyDown(folder, { key: 'ArrowDown' })
    const orders = screen.getByRole('treeitem', { name: 'orders' })
    await waitFor(() => {
      expect(orders).toHaveAttribute('aria-selected', 'true')
    })
    expect(useWorkspaceStore.getState().selectedPath).toBe(ORDERS_PATH)

    fireEvent.keyDown(orders, { key: 'ArrowDown' })
    const users = screen.getByRole('treeitem', { name: 'users' })
    await waitFor(() => {
      expect(users).toHaveAttribute('aria-selected', 'true')
    })

    fireEvent.keyDown(users, { key: 'Enter' })
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('request_load', { path: USERS_PATH })
    })
    expect(await screen.findByRole('tab', { name: 'users' })).toBeInTheDocument()

    const deleteOrders = screen.getByRole('button', { name: 'Delete orders' })
    expect(deleteOrders).toBeEnabled()
    expect(deleteOrders.tabIndex).toBe(0)
    expect(deleteOrders.parentElement?.className).toContain('group-focus-within:opacity-100')
    deleteOrders.focus()
    expect(deleteOrders).toHaveFocus()
  })

  it('rejects a leading-dot name without calling the backend', async () => {
    await renderWorkspace()
    const callsBefore = invokeMock.mock.calls.length

    fireEvent.click(screen.getByRole('button', { name: 'New folder' }))
    const dialog = screen.getByRole('dialog', { name: 'New folder' })
    const input = within(dialog).getByLabelText('Name')
    fireEvent.change(input, { target: { value: '.hidden' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create folder' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Names cannot start with a dot.',
    )
    expect(input).toHaveAttribute('aria-invalid', 'true')
    await act(async () => {
      await Promise.resolve()
    })
    expect(invokeMock.mock.calls).toHaveLength(callsBefore)
    expect(invokeMock).not.toHaveBeenCalledWith('workspace_create_folder', expect.anything())
  })

  it('shows a failed open, keeps no phantom workspace and succeeds on retry', async () => {
    let attempts = 0
    installBackend({
      openWorkspace: async (path) => {
        attempts += 1
        if (attempts === 1) {
          throw { code: 'PATH_NOT_ALLOWED', message: 'Workspace folder does not exist' }
        }

        return { ...workspaceInfo, root: path }
      },
    })
    openMock.mockResolvedValue(ROOT)
    render(<App />)

    expect(screen.getByText('No workspace open')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open workspace' }))

    expect(
      await screen.findByText('PATH_NOT_ALLOWED: Workspace folder does not exist'),
    ).toBeInTheDocument()
    expect(useWorkspaceStore.getState().info).toBeNull()
    expect(useWorkspaceStore.getState().tree).toBeNull()
    expect(useWorkspaceStore.getState().error).toBe(
      'PATH_NOT_ALLOWED: Workspace folder does not exist',
    )
    expect(screen.getByText('No workspace open')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open workspace' })).toBeEnabled()
    expect(screen.queryByText(REQUESTS_FOLDER)).not.toBeInTheDocument()
    expect(commandCalls('workspace_tree')).toBe(0)
    expect(listenMock.mock.calls.filter(([event]) => event === 'workspace:changed')).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Open workspace' }))

    expect(await screen.findByText(REQUESTS_FOLDER)).toBeInTheDocument()
    expect(attempts).toBe(2)
    expect(useWorkspaceStore.getState().info?.root).toBe(ROOT)
    expect(useWorkspaceStore.getState().error).toBeNull()
    expect(commandCalls('workspace_tree')).toBe(1)
  })
})
