import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ChangeEvent } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  EnvironmentList,
  EnvironmentSummary,
  HttpResponseMeta,
  LoadedEnvironment,
  LoadedRequest,
  RequestFile,
  WorkspaceInfo,
  WorkspaceTree,
} from '@/types'
import { useEnvironmentStore } from '@/stores/environmentStore'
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
const listenMock = vi.mocked(listen)
const openMock = vi.mocked(open)

const ROOT = 'C:\\Dev\\environment-qa'
const REQUEST_PATH = 'requests/users.ferro.json'

const workspaceInfo: WorkspaceInfo = {
  root: ROOT,
  name: 'environment-qa',
  initialized: false,
}

const workspaceTree: WorkspaceTree = {
  root: ROOT,
  name: 'environment-qa',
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

let summaries: EnvironmentSummary[] = []
let active: string | null = null
let defaultEnvironment: string | null = null
let loadedMap: Record<string, LoadedEnvironment> = {}
let loadCalls: string[] = []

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

function makeResponseMeta(): HttpResponseMeta {
  return {
    requestId: 'environment-qa-request',
    status: 200,
    statusText: 'OK',
    httpVersion: 'HTTP/1.1',
    headers: [{ name: 'content-type', value: 'text/plain' }],
    url: 'https://api.test/users',
    finalUrl: 'https://api.test/users',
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

function stagingLoaded(baseUrl = 'https://staging.test'): LoadedEnvironment {
  return {
    name: 'staging',
    hash: 'hash-staging',
    secretHash: 'secret-hash-staging',
    modifiedAt: 1,
    values: [{ key: 'baseUrl', value: baseUrl, enabled: true }],
    secrets: [{ key: 'apiSecret', value: 'secret-value', enabled: true }],
  }
}

function productionLoaded(): LoadedEnvironment {
  return {
    name: 'production',
    hash: 'hash-production',
    secretHash: null,
    modifiedAt: 2,
    values: [{ key: 'baseUrl', value: 'https://api.test', enabled: true }],
    secrets: [],
  }
}

function resetBackend(): void {
  summaries = [
    { name: 'staging', valueCount: 1, secretCount: 1 },
    { name: 'production', valueCount: 1, secretCount: 0 },
  ]
  active = 'staging'
  defaultEnvironment = 'production'
  loadedMap = {
    staging: stagingLoaded(),
    production: productionLoaded(),
  }
  loadCalls = []
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {}
  }

  return value as Record<string, unknown>
}

function stringArg(args: unknown, key: string): string {
  const value = asRecord(args)[key]
  return typeof value === 'string' ? value : ''
}

function installBackend(): void {
  invokeMock.mockImplementation((command, args) => {
    switch (command) {
      case 'workspace_restore':
      case 'workspace_open':
        return Promise.resolve(workspaceInfo)
      case 'workspace_tree':
        return Promise.resolve(workspaceTree)
      case 'request_load':
        return Promise.resolve(makeLoadedRequest())
      case 'http_send':
        return Promise.resolve(makeResponseMeta())
      case 'environment_list': {
        const result: EnvironmentList = {
          environments: summaries.map((summary) => ({ ...summary })),
          active,
          default: defaultEnvironment,
        }
        return Promise.resolve(result)
      }
      case 'environment_load': {
        const name = stringArg(args, 'name')
        loadCalls.push(name)
        const loaded = loadedMap[name]
        return loaded
          ? Promise.resolve({ ...loaded })
          : Promise.reject({ code: 'NOT_FOUND', message: 'Environment not found' })
      }
      case 'environment_activate': {
        const record = asRecord(args)
        const name = typeof record.name === 'string' ? record.name : null
        active = name
        return Promise.resolve(name)
      }
      case 'environment_delete': {
        const name = stringArg(args, 'name')
        delete loadedMap[name]
        summaries = summaries.filter((summary) => summary.name !== name)
        if (active === name) {
          active = null
        }
        return Promise.resolve(null)
      }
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

async function openRequest(): Promise<void> {
  fireEvent.click(screen.getByRole('treeitem', { name: 'requests' }))
  fireEvent.click(screen.getByRole('treeitem', { name: 'users' }))
  await waitFor(() => {
    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/users')
  })
}

async function openManager(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: 'Manage environments' }))
  const dialog = await screen.findByRole('dialog', { name: 'Environments' })
  await within(dialog).findByLabelText('Public variable key 1')
  return dialog
}

describe('environment QA', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    listenMock.mockReset()
    openMock.mockReset()
    resetBackend()

    useWorkspaceStore.getState().reset()
    useTabsStore.getState().reset()
    useRequestStore.getState().reset()
    useResponseStore.getState().reset()
    useSaveStore.getState().reset()
    useUiStore.getState().reset()
    useEnvironmentStore.getState().reset()

    vi.stubGlobal('ResizeObserver', ResizeObserverMock)
    listenMock.mockResolvedValue(() => undefined)
  })

  it('refreshes the list without losing the open request draft', async () => {
    await renderWorkspace()
    await openRequest()

    const urlInput = screen.getByLabelText('Request URL')
    fireEvent.change(urlInput, { target: { value: 'https://api.test/unsaved-draft' } })

    summaries = [...summaries, { name: 'qa', valueCount: 0, secretCount: 0 }]
    fireEvent.click(screen.getByRole('button', { name: 'Refresh environments' }))

    expect(await screen.findByRole('option', { name: 'qa' })).toBeInTheDocument()
    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/unsaved-draft')
    expect(useRequestStore.getState().dirty).toBe(true)
  })

  it('reloads external edits from a clean manager but keeps dirty edits', async () => {
    await renderWorkspace()
    const dialog = await openManager()

    fireEvent.change(within(dialog).getByLabelText('Public variable value 1'), {
      target: { value: 'https://local.edit' },
    })

    loadedMap.staging = stagingLoaded('https://external.test')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Refresh environments' }))

    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Refresh environments' })).toBeEnabled()
    })
    expect(within(dialog).getByLabelText('Public variable value 1')).toHaveValue(
      'https://local.edit',
    )
    expect(loadCalls.filter((name) => name === 'staging')).toHaveLength(1)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close environments' }))
    const discard = await screen.findByRole('alertdialog', { name: 'Discard unsaved changes?' })
    fireEvent.click(within(discard).getByRole('button', { name: 'Discard' }))

    const reopened = await openManager()
    await waitFor(() => {
      expect(within(reopened).getByLabelText('Public variable value 1')).toHaveValue(
        'https://external.test',
      )
    })
    expect(loadCalls.filter((name) => name === 'staging')).toHaveLength(2)
  })

  it('reloads external edits when the manager is clean', async () => {
    await renderWorkspace()
    const dialog = await openManager()

    loadedMap.staging = stagingLoaded('https://external.test')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Refresh environments' }))

    await waitFor(() => {
      expect(within(dialog).getByLabelText('Public variable value 1')).toHaveValue(
        'https://external.test',
      )
    })
    expect(loadCalls.filter((name) => name === 'staging')).toHaveLength(2)
  })

  it('sends the active environment implicitly after switching environments', async () => {
    await renderWorkspace()
    await openRequest()

    const select = screen.getByRole('combobox', { name: 'Active environment' })
    fireEvent.change(select, { target: { value: 'production' } })

    await waitFor(() => {
      expect(select).toHaveValue('production')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    await waitFor(() => {
      expect(invokeMock.mock.calls.some(([name]) => name === 'http_send')).toBe(true)
    })
    const call = invokeMock.mock.calls.find(([name]) => name === 'http_send')
    const input = asRecord(asRecord(call?.[1]).input)
    expect(input).not.toHaveProperty('environmentOverride')
    expect(asRecord(input.request).url).toBe('https://api.test/users')
  })

  it('shows the empty state after deleting the last environment', async () => {
    summaries = [{ name: 'staging', valueCount: 1, secretCount: 1 }]
    loadedMap = { staging: stagingLoaded() }
    active = 'staging'

    await renderWorkspace()
    const dialog = await openManager()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete environment' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'Delete environment?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' }))

    expect(await within(dialog).findByText('No environments yet')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByRole('combobox', { name: 'Active environment' })).toHaveValue('')
    })
  })
})
