import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ChangeEvent } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  CookieEntry,
  CookieList,
  EnvironmentList,
  LoadedEnvironment,
  LoadedRequest,
  RequestFile,
  WorkspaceInfo,
  WorkspaceTree,
} from '@/types'
import { useCookieStore } from '@/stores/cookieStore'
import { useEnvironmentStore } from '@/stores/environmentStore'
import { useHistoryStore } from '@/stores/historyStore'
import { useRequestStore } from '@/stores/requestStore'
import { useResponseStore } from '@/stores/responseStore'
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
const listenMock = vi.mocked(listen)
const openMock = vi.mocked(open)

const ROOT = 'C:\\Dev\\panels'
const REQUEST_PATH = 'requests/users.ferro.json'

const workspaceInfo: WorkspaceInfo = {
  root: ROOT,
  name: 'panels',
  initialized: false,
}

const workspaceTree: WorkspaceTree = {
  root: ROOT,
  name: 'panels',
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

const environmentList: EnvironmentList = {
  environments: [{ name: 'staging', valueCount: 1, secretCount: 0 }],
  active: 'staging',
  default: null,
}

const loadedEnvironment: LoadedEnvironment = {
  name: 'staging',
  hash: 'env-hash',
  secretHash: null,
  modifiedAt: 1,
  values: [{ key: 'baseUrl', value: 'https://api.test', enabled: true }],
  secrets: [],
}

function makeRequest(): RequestFile {
  return {
    version: 1,
    method: 'GET',
    url: 'https://api.test/users',
    params: [],
    headers: [],
    auth: { type: 'none' },
    body: { type: 'none' },
  }
}

function makeLoadedRequest(): LoadedRequest {
  return {
    path: REQUEST_PATH,
    name: 'users',
    hash: 'request-hash',
    modifiedAt: 1,
    request: makeRequest(),
  }
}

const capturedCookie: CookieEntry = {
  name: 'session',
  domain: 'api.test',
  path: '/',
  secure: true,
  httpOnly: true,
  session: true,
  expiresAt: null,
  value: '********',
}

let cookies: CookieEntry[] = [capturedCookie]
let cookieListCalls = 0

function installBackend(): void {
  invokeMock.mockImplementation((command) => {
    switch (command) {
      case 'workspace_restore':
      case 'workspace_open':
        return Promise.resolve(workspaceInfo)
      case 'workspace_close':
        return Promise.resolve(null)
      case 'workspace_tree':
        return Promise.resolve(workspaceTree)
      case 'request_load':
        return Promise.resolve(makeLoadedRequest())
      case 'environment_list':
        return Promise.resolve(environmentList)
      case 'environment_load':
        return Promise.resolve(loadedEnvironment)
      case 'cookies_list': {
        cookieListCalls += 1
        const result: CookieList = {
          cookies: cookies.map((cookie) => ({ ...cookie })),
          total: cookies.length,
        }
        return Promise.resolve(result)
      }
      case 'cookies_clear': {
        const count = cookies.length
        cookies = []
        return Promise.resolve(count)
      }
      case 'cookies_delete':
        return Promise.resolve(true)
      default:
        return Promise.reject(new Error(`Unexpected command: ${command}`))
    }
  })
}

class ResizeObserverMock {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

async function renderWorkspace(): Promise<void> {
  installBackend()
  await useWorkspaceStore.getState().restore()
  render(<App />)
  await screen.findByRole('option', { name: 'staging' })
}

describe('main chrome panels', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    listenMock.mockReset()
    openMock.mockReset()
    cookies = [capturedCookie]
    cookieListCalls = 0
    localStorage.clear()

    useWorkspaceStore.getState().reset()
    useTabsStore.getState().reset()
    useRequestStore.getState().reset()
    useResponseStore.getState().reset()
    useHistoryStore.getState().reset()
    useCookieStore.getState().reset()
    useUiStore.getState().reset()
    useEnvironmentStore.getState().reset()

    vi.stubGlobal('ResizeObserver', ResizeObserverMock)
    listenMock.mockResolvedValue(() => undefined)
  })

  it('opens request history from the sidebar and the request toolbar', async () => {
    await renderWorkspace()

    const sidebarButton = screen.getByRole('button', { name: 'Request history' })
    const toolbarButton = screen.getByRole('button', { name: 'Open request history' })
    expect(sidebarButton).toBeVisible()
    expect(toolbarButton).toBeVisible()

    sidebarButton.focus()
    fireEvent.click(sidebarButton)

    const dialog = await screen.findByRole('dialog', { name: 'Request history' })
    expect(
      await within(dialog).findByText('No history yet. Sent requests will appear here.'),
    ).toBeVisible()
    expect(useUiStore.getState().activePanel).toBe('history')

    const closeButton = within(dialog).getByRole('button', { name: 'Close history' })
    await waitFor(() => expect(closeButton).toHaveFocus())
    fireEvent.keyDown(closeButton, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(useUiStore.getState().activePanel).toBeNull()
    expect(sidebarButton).toHaveFocus()

    fireEvent.click(toolbarButton)
    const reopened = await screen.findByRole('dialog', { name: 'Request history' })
    fireEvent.click(within(reopened).getByRole('button', { name: 'Close history' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('opens the cookie jar from the sidebar, shows masked cookies and confirms clearing', async () => {
    await renderWorkspace()

    fireEvent.click(screen.getByRole('button', { name: 'Cookie jar' }))
    const dialog = await screen.findByRole('dialog', { name: 'Cookie jar' })

    expect(await within(dialog).findByText('session')).toBeVisible()
    expect(within(dialog).getByText('api.test')).toBeVisible()
    expect(within(dialog).getByText('********')).toBeVisible()
    expect(cookieListCalls).toBeGreaterThanOrEqual(1)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear jar' }))
    const confirm = screen.getByRole('alertdialog', { name: 'Clear cookie jar?' })
    expect(confirm).toHaveTextContent(
      'Remove all 1 cookie from the in-memory jar? Later requests will no longer send them.',
    )
    expect(confirm).toHaveTextContent('Workspace and Git-tracked files are not changed.')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(within(dialog).getByText('session')).toBeVisible()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close cookie jar' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(useUiStore.getState().activePanel).toBeNull()
  })

  it('keeps the Environment manager opened through the shared UI store action', async () => {
    await renderWorkspace()

    fireEvent.click(screen.getByRole('button', { name: 'Manage environments' }))
    expect(await screen.findByRole('dialog', { name: 'Environments' })).toBeVisible()
    expect(useUiStore.getState().environmentManagerOpen).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Close environments' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Environments' })).not.toBeInTheDocument(),
    )
    expect(useUiStore.getState().environmentManagerOpen).toBe(false)

    act(() => {
      useUiStore.getState().openEnvironmentManager()
    })
    expect(await screen.findByRole('dialog', { name: 'Environments' })).toBeVisible()
  })
})
