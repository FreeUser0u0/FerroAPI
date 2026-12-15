import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ChangeEvent } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  EnvironmentList,
  EnvironmentSummary,
  EnvironmentValue,
  HttpResponseMeta,
  LoadedEnvironment,
  LoadedRequest,
  RequestFile,
  SavedRequest,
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

const ROOT = 'C:\\Dev\\environments'
const REQUEST_PATH = 'requests/users.ferro.json'

const workspaceInfo: WorkspaceInfo = {
  root: ROOT,
  name: 'environments',
  initialized: false,
}

const workspaceTree: WorkspaceTree = {
  root: ROOT,
  name: 'environments',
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

interface SaveCall {
  name: string
  values: EnvironmentValue[]
  secrets: EnvironmentValue[]
  baseHash: string
  secretBaseHash: string | null
  force: boolean
}

let summaries: EnvironmentSummary[] = []
let active: string | null = null
let defaultEnvironment: string | null = null
let loadedMap: Record<string, LoadedEnvironment> = {}
let saveCalls: SaveCall[] = []
let failNextSave = false
let activateFailure: string | null = null
let listCalls = 0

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
    requestId: 'environment-request',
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

function makeSavedRequest(): SavedRequest {
  return {
    path: REQUEST_PATH,
    name: 'users',
    hash: 'request-hash-2',
    modifiedAt: 2,
    created: false,
  }
}

function stagingLoaded(): LoadedEnvironment {
  return {
    name: 'staging',
    hash: 'hash-1',
    secretHash: 'secret-hash-1',
    modifiedAt: 1,
    values: [
      { key: 'baseUrl', value: 'https://staging.test', enabled: true },
      { key: 'apiToken', value: 'public-token', enabled: false },
    ],
    secrets: [{ key: 'apiSecret', value: 'secret-value', enabled: true }],
  }
}

function productionLoaded(): LoadedEnvironment {
  return {
    name: 'production',
    hash: 'hash-2',
    secretHash: null,
    modifiedAt: 2,
    values: [{ key: 'baseUrl', value: 'https://api.test', enabled: true }],
    secrets: [],
  }
}

function resetBackend(): void {
  summaries = [
    { name: 'staging', valueCount: 2, secretCount: 1 },
    { name: 'production', valueCount: 1, secretCount: 0 },
  ]
  active = 'staging'
  defaultEnvironment = 'production'
  loadedMap = {
    staging: stagingLoaded(),
    production: productionLoaded(),
  }
  saveCalls = []
  failNextSave = false
  activateFailure = null
  listCalls = 0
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

function valuesArg(args: unknown, key: string): EnvironmentValue[] {
  const value = asRecord(args)[key]
  return Array.isArray(value) ? (value as EnvironmentValue[]) : []
}

function installBackend(): void {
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
        return Promise.resolve(makeLoadedRequest())
      case 'request_save':
        return Promise.resolve(makeSavedRequest())
      case 'http_send':
        return Promise.resolve(makeResponseMeta())
      case 'environment_list': {
        listCalls += 1
        const result: EnvironmentList = {
          environments: summaries.map((summary) => ({ ...summary })),
          active,
          default: defaultEnvironment,
        }
        return Promise.resolve(result)
      }
      case 'environment_load': {
        const name = stringArg(args, 'name')
        const loaded = loadedMap[name]
        return loaded
          ? Promise.resolve(loaded)
          : Promise.reject({ code: 'NOT_FOUND', message: 'Environment not found' })
      }
      case 'environment_activate': {
        const record = asRecord(args)
        const name = typeof record.name === 'string' ? record.name : null
        if (name !== null && activateFailure === name) {
          return Promise.reject({ code: 'NOT_FOUND', message: 'Environment not found' })
        }

        active = name
        return Promise.resolve(name)
      }
      case 'environment_save': {
        const record = asRecord(args)
        const call: SaveCall = {
          name: stringArg(args, 'name'),
          values: valuesArg(args, 'values'),
          secrets: valuesArg(args, 'secrets'),
          baseHash: stringArg(args, 'baseHash'),
          secretBaseHash: typeof record.secretBaseHash === 'string' ? record.secretBaseHash : null,
          force: record.force === true,
        }
        saveCalls.push(call)

        if (!call.force && failNextSave) {
          failNextSave = false
          return Promise.reject({
            code: 'CONFLICT',
            message: 'Environment changed on disk since it was loaded',
          })
        }

        const saved: LoadedEnvironment = {
          name: call.name,
          hash: `saved-hash-${saveCalls.length}`,
          secretHash: call.secrets.length > 0 ? `saved-secret-hash-${saveCalls.length}` : null,
          modifiedAt: 10 + saveCalls.length,
          values: call.values,
          secrets: call.secrets,
        }
        loadedMap[call.name] = saved

        const summary = summaries.find((candidate) => candidate.name === call.name)
        if (summary) {
          summary.valueCount = call.values.length
          summary.secretCount = call.secrets.length
        }

        return Promise.resolve(saved)
      }
      case 'environment_create': {
        const name = stringArg(args, 'name')
        if (loadedMap[name]) {
          return Promise.reject({ code: 'CONFLICT', message: 'Environment already exists' })
        }

        const created: LoadedEnvironment = {
          name,
          hash: `hash-${name}`,
          secretHash: null,
          modifiedAt: 3,
          values: [],
          secrets: [],
        }
        loadedMap[name] = created
        summaries = [...summaries, { name, valueCount: 0, secretCount: 0 }].sort((left, right) =>
          left.name.localeCompare(right.name),
        )
        return Promise.resolve(created)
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

function commandCalls(command: string): number {
  return invokeMock.mock.calls.filter(([name]) => name === command).length
}

async function renderWorkspace(): Promise<void> {
  installBackend()
  await useWorkspaceStore.getState().restore()
  render(<App />)
  await screen.findByRole('option', { name: 'staging' })
}

async function openManager(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: 'Manage environments' }))
  const dialog = await screen.findByRole('dialog', { name: 'Environments' })
  await within(dialog).findByLabelText('Public variable key 1')
  return dialog
}

describe('environment UI', () => {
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

  it('lists environments after workspace restore with the active name and counts', async () => {
    await renderWorkspace()

    const select = screen.getByRole('combobox', { name: 'Active environment' })
    await waitFor(() => {
      expect(select).toHaveValue('staging')
    })
    expect(screen.getByText('2 variables · 1 secret')).toBeInTheDocument()
    expect(screen.getByText('Default: production')).toBeInTheDocument()
  })

  it('activates an environment and clears it through the sidebar selector', async () => {
    await renderWorkspace()
    const select = screen.getByRole('combobox', { name: 'Active environment' })
    await waitFor(() => {
      expect(select).toHaveValue('staging')
    })

    fireEvent.change(select, { target: { value: 'production' } })

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('environment_activate', { name: 'production' })
    })
    await waitFor(() => {
      expect(select).toHaveValue('production')
    })
    expect(await screen.findByText('Active environment: production')).toBeInTheDocument()

    fireEvent.change(select, { target: { value: '' } })

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('environment_activate', { name: null })
    })
    expect(await screen.findByText('Environment cleared')).toBeInTheDocument()
  })

  it('keeps the previous selection and shows a toast when activation fails', async () => {
    activateFailure = 'production'
    await renderWorkspace()
    const select = screen.getByRole('combobox', { name: 'Active environment' })
    await waitFor(() => {
      expect(select).toHaveValue('staging')
    })

    fireEvent.change(select, { target: { value: 'production' } })

    expect(await screen.findByText('NOT_FOUND: Environment not found')).toBeInTheDocument()
    await waitFor(() => {
      expect(select).toHaveValue('staging')
    })
  })

  it('loads the active environment and saves public and secret edits with Ctrl+S', async () => {
    await renderWorkspace()
    const dialog = await openManager()

    expect(within(dialog).getByLabelText('Public variable key 1')).toHaveValue('baseUrl')
    expect(within(dialog).getByLabelText('Secret variable key 1')).toHaveValue('apiSecret')

    fireEvent.change(within(dialog).getByLabelText('Public variable value 1'), {
      target: { value: 'https://staging-2.test' },
    })
    fireEvent.change(within(dialog).getByLabelText('Secret variable value 1'), {
      target: { value: 'secret-2' },
    })

    fireEvent.keyDown(window, { key: 's', ctrlKey: true })

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('environment_save', {
        name: 'staging',
        values: [
          { key: 'baseUrl', value: 'https://staging-2.test', enabled: true },
          { key: 'apiToken', value: 'public-token', enabled: false },
        ],
        secrets: [{ key: 'apiSecret', value: 'secret-2', enabled: true }],
        baseHash: 'hash-1',
        secretBaseHash: 'secret-hash-1',
        force: false,
      })
    })

    expect(invokeMock).not.toHaveBeenCalledWith('request_save', expect.anything())
    expect(await screen.findByText('Saved environment staging')).toBeInTheDocument()
  })

  it('disables Save and shows an inline error for an empty key without IPC', async () => {
    await renderWorkspace()
    const dialog = await openManager()

    fireEvent.change(within(dialog).getByLabelText('Public variable key 1'), {
      target: { value: '' },
    })

    expect(within(dialog).getByRole('button', { name: 'Save environment' })).toBeDisabled()
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      'Public variable 1: use a letter or _ first, then letters, digits, _, . or - (max 64).',
    )

    const callsBefore = commandCalls('environment_save')
    fireEvent.keyDown(window, { key: 's', ctrlKey: true })

    await act(async () => {
      await Promise.resolve()
    })
    expect(commandCalls('environment_save')).toBe(callsBefore)
  })

  it('shows the conflict banner and overwrites with force on request', async () => {
    failNextSave = true
    await renderWorkspace()
    const dialog = await openManager()

    fireEvent.change(within(dialog).getByLabelText('Public variable value 1'), {
      target: { value: 'https://conflict.test' },
    })
    fireEvent.keyDown(window, { key: 's', ctrlKey: true })

    expect(
      await within(dialog).findByText('Environment changed on disk since it was loaded'),
    ).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Save environment' })).toBeDisabled()
    expect(saveCalls).toHaveLength(1)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Overwrite' }))

    await waitFor(() => {
      expect(saveCalls).toHaveLength(2)
    })
    expect(saveCalls[1]).toMatchObject({
      name: 'staging',
      baseHash: 'hash-1',
      secretBaseHash: 'secret-hash-1',
      force: true,
    })
    await waitFor(() => {
      expect(
        within(dialog).queryByText('Environment changed on disk since it was loaded'),
      ).not.toBeInTheDocument()
    })
  })

  it('reloads from disk and discards local edits from the conflict banner', async () => {
    failNextSave = true
    await renderWorkspace()
    const dialog = await openManager()

    fireEvent.change(within(dialog).getByLabelText('Public variable value 1'), {
      target: { value: 'https://local.test' },
    })
    fireEvent.keyDown(window, { key: 's', ctrlKey: true })

    expect(
      await within(dialog).findByText('Environment changed on disk since it was loaded'),
    ).toBeInTheDocument()

    loadedMap.staging = {
      name: 'staging',
      hash: 'hash-disk',
      secretHash: null,
      modifiedAt: 9,
      values: [{ key: 'baseUrl', value: 'https://disk.test', enabled: true }],
      secrets: [],
    }

    fireEvent.click(within(dialog).getByRole('button', { name: 'Reload' }))

    await waitFor(() => {
      expect(within(dialog).getByLabelText('Public variable value 1')).toHaveValue(
        'https://disk.test',
      )
    })
    expect(invokeMock).toHaveBeenCalledWith('environment_load', { name: 'staging' })
    expect(
      within(dialog).queryByText('Environment changed on disk since it was loaded'),
    ).not.toBeInTheDocument()
  })

  it('creates a new environment, refreshes the list and loads it', async () => {
    await renderWorkspace()
    const dialog = await openManager()
    const listsBefore = listCalls

    fireEvent.click(within(dialog).getByRole('button', { name: 'New environment' }))
    const createDialog = screen.getByRole('dialog', { name: 'New environment' })
    fireEvent.change(within(createDialog).getByLabelText('Name'), {
      target: { value: 'local' },
    })
    fireEvent.click(within(createDialog).getByRole('button', { name: 'Create environment' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('environment_create', { name: 'local' })
    })
    await waitFor(() => {
      expect(listCalls).toBeGreaterThan(listsBefore)
    })
    expect(await within(dialog).findByRole('heading', { name: 'local' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'New environment' })).not.toBeInTheDocument()
  })

  it('deletes an environment after confirmation and selects another one', async () => {
    await renderWorkspace()
    const dialog = await openManager()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete environment' }))
    const confirm = screen.getByRole('alertdialog', { name: 'Delete environment?' })
    expect(confirm).toHaveTextContent('Recycle Bin')

    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('environment_delete', { name: 'staging' })
    })
    await waitFor(() => {
      expect(within(dialog).getByRole('heading', { name: 'production' })).toBeInTheDocument()
    })
    expect(invokeMock).toHaveBeenCalledWith('environment_load', { name: 'production' })
    expect(within(dialog).queryByText('staging')).not.toBeInTheDocument()
  })

  it('asks before switching away from dirty edits and keeps them on cancel', async () => {
    await renderWorkspace()
    const dialog = await openManager()

    fireEvent.change(within(dialog).getByLabelText('Public variable value 1'), {
      target: { value: 'https://edited.test' },
    })

    fireEvent.click(within(dialog).getByRole('button', { name: /^production/ }))
    const discard = screen.getByRole('alertdialog', { name: 'Discard unsaved changes?' })
    fireEvent.click(within(discard).getByRole('button', { name: 'Cancel' }))

    expect(within(dialog).getByRole('heading', { name: 'staging' })).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Public variable value 1')).toHaveValue(
      'https://edited.test',
    )

    fireEvent.click(within(dialog).getByRole('button', { name: /^production/ }))
    const confirm = screen.getByRole('alertdialog', { name: 'Discard unsaved changes?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Discard' }))

    await waitFor(() => {
      expect(within(dialog).getByRole('heading', { name: 'production' })).toBeInTheDocument()
    })
    expect(within(dialog).getByLabelText('Public variable value 1')).toHaveValue('https://api.test')
    expect(invokeMock).toHaveBeenCalledWith('environment_load', { name: 'production' })
  })

  it('guards dirty edits when closing the manager with Escape', async () => {
    await renderWorkspace()
    const dialog = await openManager()

    fireEvent.change(within(dialog).getByLabelText('Public variable value 1'), {
      target: { value: 'https://edited.test' },
    })
    fireEvent.keyDown(window, { key: 'Escape' })

    const discard = screen.getByRole('alertdialog', { name: 'Discard unsaved changes?' })
    fireEvent.click(within(discard).getByRole('button', { name: 'Discard' }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Environments' })).not.toBeInTheDocument()
    })
  })

  it('disables the selector and manager without a workspace and avoids environment IPC', async () => {
    render(<App />)

    const select = screen.getByRole('combobox', { name: 'Active environment' })
    expect(select).toBeDisabled()
    expect(within(select).getByRole('option', { name: 'Open a workspace' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Manage environments' })).toBeDisabled()

    await act(async () => {
      await Promise.resolve()
    })
    expect(commandCalls('environment_list')).toBe(0)
    expect(commandCalls('environment_load')).toBe(0)
  })

  it('closes the manager and resets the selector when the workspace closes', async () => {
    await renderWorkspace()
    await openManager()

    fireEvent.click(screen.getByRole('button', { name: 'Close workspace' }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Environments' })).not.toBeInTheDocument()
    })
    const select = screen.getByRole('combobox', { name: 'Active environment' })
    expect(select).toBeDisabled()
    await waitFor(() => {
      expect(select).toHaveValue('')
    })
  })

  it('blocks request hotkeys while the manager is open', async () => {
    await renderWorkspace()
    fireEvent.click(screen.getByRole('treeitem', { name: 'requests' }))
    fireEvent.click(screen.getByRole('treeitem', { name: 'users' }))
    await waitFor(() => {
      expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/users')
    })

    const dialog = await openManager()
    fireEvent.change(within(dialog).getByLabelText('Public variable value 1'), {
      target: { value: 'https://blocking.test' },
    })

    fireEvent.keyDown(window, { key: 's', ctrlKey: true })

    await waitFor(() => {
      expect(commandCalls('environment_save')).toBe(1)
    })
    expect(commandCalls('request_save')).toBe(0)

    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true })

    await act(async () => {
      await Promise.resolve()
    })
    expect(commandCalls('http_send')).toBe(0)
  })

  it('restores request hotkeys after the manager closes', async () => {
    await renderWorkspace()
    fireEvent.change(screen.getByLabelText('Request URL'), {
      target: { value: 'https://api.test/after-close' },
    })

    const dialog = await openManager()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close environments' }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Environments' })).not.toBeInTheDocument()
    })
    expect(useUiStore.getState().blockingModalCount).toBe(0)

    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true })

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('http_send', expect.anything())
    })
  })
})
