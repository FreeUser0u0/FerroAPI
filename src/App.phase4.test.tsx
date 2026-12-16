import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ChangeEvent } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AppSettings,
  LoadedMock,
  LoadTestEvent,
  LoadTestResult,
  MockStatus,
  RequestFile,
  WorkspaceInfo,
  WorkspaceTree,
} from '@/types'
import { useEnvironmentStore } from '@/stores/environmentStore'
import { useMockStore } from '@/stores/mockStore'
import { useRequestStore } from '@/stores/requestStore'
import { useResponseStore } from '@/stores/responseStore'
import { useSaveStore } from '@/stores/saveStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabsStore } from '@/stores/tabsStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import App from './App'

vi.mock('@tauri-apps/api/core', () => {
  class Channel<T> {
    onmessage: ((event: T) => void) | null = null

    send(event: T): void {
      this.onmessage?.(event)
    }
  }

  return { invoke: vi.fn(), Channel }
})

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

const ROOT = 'C:\\Dev\\phase-four'
const WORKSPACE: WorkspaceInfo = { root: ROOT, name: 'phase-four', initialized: false }
const TREE: WorkspaceTree = {
  root: ROOT,
  name: 'phase-four',
  scannedAt: 1,
  requestCount: 0,
  nodes: [],
}

const REQUEST: RequestFile = {
  version: 1,
  method: 'GET',
  url: 'http://127.0.0.1:8787/health',
  params: [],
  headers: [],
  auth: { type: 'none' },
  body: { type: 'none' },
}

const DEFAULT_SETTINGS: AppSettings = {
  version: 1,
  mockHost: '127.0.0.1',
  mockPort: 8787,
  loadTestRequests: 100,
  loadTestConcurrency: 10,
  loadTestTimeoutMs: 30000,
  theme: 'ferro-dark',
}

const RUN_RESULT: LoadTestResult = {
  runId: 'run-1',
  total: 4,
  completed: 4,
  succeeded: 4,
  failed: 0,
  cancelled: false,
  durationMs: 250,
  requestsPerSecond: 16,
  latency: {
    minMs: 10,
    p50Ms: 20,
    p90Ms: 40,
    p95Ms: 45,
    p99Ms: 50,
    maxMs: 50,
    meanMs: 25,
  },
  statuses: [{ status: 200, count: 4 }],
  errors: [],
  bytesReceived: 400,
}

function asRecord(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return {}
  }
  return args as Record<string, unknown>
}

let status: MockStatus
let loadedMock: LoadedMock
let saveCalls: Array<Record<string, unknown>> = []
let settings: AppSettings
let settingsSaves: AppSettings[] = []
let loadTestInputs: Array<Record<string, unknown>> = []
let cancelledRuns: string[] = []
let holdLoadTest = false
let conflictOnSave = false
let deleted = false

function idleStatus(): MockStatus {
  return {
    running: false,
    host: null,
    port: null,
    routeCount: 1,
    requestCount: 0,
    startedAt: null,
  }
}

function runningStatus(): MockStatus {
  return {
    running: true,
    host: '127.0.0.1',
    port: 8787,
    routeCount: 1,
    requestCount: 0,
    startedAt: 1,
  }
}

function resetBackend(): void {
  status = idleStatus()
  loadedMock = {
    name: 'health',
    hash: 'mock-hash-1',
    modifiedAt: 1,
    mock: {
      version: 1,
      method: 'GET',
      path: '/health',
      status: 200,
      headers: [],
      body: '{"ok":true}',
      delayMs: 0,
      enabled: true,
    },
  }
  saveCalls = []
  settings = { ...DEFAULT_SETTINGS }
  settingsSaves = []
  loadTestInputs = []
  cancelledRuns = []
  holdLoadTest = false
  conflictOnSave = false
  deleted = false
}

function installBackend(): void {
  invokeMock.mockImplementation((command, args) => {
    switch (command) {
      case 'workspace_restore':
      case 'workspace_open':
        return Promise.resolve(WORKSPACE)
      case 'workspace_tree':
        return Promise.resolve(TREE)
      case 'workspace_close':
        return Promise.resolve(null)
      case 'request_load':
        return Promise.resolve({
          path: 'health.ferro.json',
          name: 'health',
          hash: 'request-hash',
          modifiedAt: 1,
          request: REQUEST,
        })
      case 'http_send':
        return Promise.reject(new Error('not used'))
      case 'environment_list':
        return Promise.resolve({ environments: [], active: null, default: null })
      case 'mock_list':
        return Promise.resolve(
          deleted
            ? []
            : [
                {
                  name: loadedMock.name,
                  method: loadedMock.mock.method,
                  path: loadedMock.mock.path,
                  status: loadedMock.mock.status,
                  enabled: loadedMock.mock.enabled,
                },
              ],
        )
      case 'mock_status':
        return Promise.resolve(status)
      case 'mock_load':
        return deleted
          ? Promise.reject({ code: 'NOT_FOUND', message: 'Mock was not found' })
          : Promise.resolve(loadedMock)
      case 'mock_delete':
        deleted = true
        return Promise.resolve(null)
      case 'mock_save': {
        const record = asRecord(args)
        saveCalls.push(record)
        if (conflictOnSave && record.force !== true) {
          return Promise.reject({
            code: 'CONFLICT',
            message: 'Mock changed on disk since it was loaded',
          })
        }
        conflictOnSave = false
        const nextMock = record.mock as LoadedMock['mock']
        loadedMock = {
          ...loadedMock,
          hash: `mock-hash-${saveCalls.length + 1}`,
          mock: nextMock,
        }
        return Promise.resolve(loadedMock)
      }
      case 'mock_start':
        status = runningStatus()
        return Promise.resolve(status)
      case 'mock_stop':
        status = idleStatus()
        return Promise.resolve(status)
      case 'mock_reload':
        return Promise.resolve(status)
      case 'mock_log':
        return Promise.resolve([])
      case 'mock_clear_log':
        return Promise.resolve(null)
      case 'settings_get':
        return Promise.resolve(settings)
      case 'settings_save': {
        const record = asRecord(args)
        settings = record.settings as AppSettings
        settingsSaves.push(settings)
        return Promise.resolve(settings)
      }
      case 'loadtest_start': {
        const record = asRecord(args)
        loadTestInputs.push(record.input as Record<string, unknown>)
        const channel = record.onEvent as { onmessage?: (event: LoadTestEvent) => void }
        if (!holdLoadTest) {
          queueMicrotask(() => {
            channel.onmessage?.({
              type: 'progress',
              completed: 2,
              total: 4,
              inFlight: 1,
              elapsedMs: 120,
            })
            channel.onmessage?.({ type: 'done', result: RUN_RESULT })
          })
        }
        return Promise.resolve({ runId: 'run-1' })
      }
      case 'loadtest_cancel': {
        const runId = asRecord(args).runId
        if (typeof runId === 'string') {
          cancelledRuns.push(runId)
        }
        return Promise.resolve(true)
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
  await screen.findByText('Mock server')
}

describe('phase 4 UI', () => {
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
    useMockStore.getState().reset()
    useSettingsStore.getState().reset()

    vi.stubGlobal('ResizeObserver', ResizeObserverMock)
    listenMock.mockResolvedValue(() => undefined)
  })

  it('starts the mock server from the sidebar and shows its address', async () => {
    await renderWorkspace()

    expect(screen.getByText('1 route · 1 enabled')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Start server' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('mock_start', undefined)
    })
    expect(await screen.findByText('Running at http://127.0.0.1:8787')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop server' })).toBeInTheDocument()
  })

  it('edits and saves a mock route through the manager', async () => {
    await renderWorkspace()

    fireEvent.click(screen.getByRole('button', { name: 'Manage mocks' }))
    const dialog = await screen.findByRole('dialog', { name: 'Mock server' })
    const statusInput = await within(dialog).findByLabelText('Mock status')
    expect(statusInput).toHaveValue(200)

    fireEvent.change(statusInput, { target: { value: '201' } })
    const pathInput = within(dialog).getByLabelText('Mock path')
    fireEvent.change(pathInput, { target: { value: '/users/:id' } })
    const bodyInput = within(dialog).getByLabelText('Mock response body')
    fireEvent.change(bodyInput, { target: { value: '{"created":true}' } })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(saveCalls).toHaveLength(1)
    })
    const call = saveCalls[0]!
    expect(call.name).toBe('health')
    expect(call.baseHash).toBe('mock-hash-1')
    expect(call.force).toBe(false)
    expect(call.mock).toMatchObject({
      path: '/users/:id',
      status: 201,
      body: '{"created":true}',
    })
    expect(await screen.findByText('Saved health')).toBeInTheDocument()
  })

  it('asks before overwriting a mock that changed on disk', async () => {
    conflictOnSave = true
    await renderWorkspace()

    fireEvent.click(screen.getByRole('button', { name: 'Manage mocks' }))
    const dialog = await screen.findByRole('dialog', { name: 'Mock server' })
    const statusInput = await within(dialog).findByLabelText('Mock status')
    fireEvent.change(statusInput, { target: { value: '202' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    expect(await within(dialog).findByText('This mock changed on disk.')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Overwrite' }))

    await waitFor(() => {
      expect(saveCalls).toHaveLength(2)
    })
    expect(saveCalls[0]?.force).toBe(false)
    expect(saveCalls[1]?.force).toBe(true)
    const overwrite = saveCalls[1]?.mock as LoadedMock['mock'] | undefined
    expect(overwrite?.status).toBe(202)
    expect(await screen.findByText('Saved health')).toBeInTheDocument()
  })

  it('deletes a mock and shows the empty state', async () => {
    await renderWorkspace()

    fireEvent.click(screen.getByRole('button', { name: 'Manage mocks' }))
    const dialog = await screen.findByRole('dialog', { name: 'Mock server' })
    await within(dialog).findByLabelText('Mock status')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete mock' }))

    const confirm = await screen.findByRole('alertdialog', { name: 'Delete mock?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('mock_delete', { name: 'health' })
    })
    expect(
      await within(dialog).findByText('No mocks yet. Create a route to start serving it locally.'),
    ).toBeInTheDocument()
    expect(within(dialog).getByText('No mock selected')).toBeInTheDocument()
    expect(await screen.findByText('Mock moved to the Recycle Bin')).toBeInTheDocument()
  })

  it('saves settings through the settings dialog', async () => {
    await renderWorkspace()

    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }))
    const dialog = await screen.findByRole('dialog', { name: 'Settings' })
    const port = await within(dialog).findByLabelText('Mock port')
    await waitFor(() => {
      expect(port).toHaveValue(8787)
    })

    fireEvent.change(port, { target: { value: '9090' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save settings' }))

    await waitFor(() => {
      expect(settingsSaves).toHaveLength(1)
    })
    expect(settingsSaves[0]).toMatchObject({
      mockHost: '127.0.0.1',
      mockPort: 9090,
      loadTestRequests: 100,
      loadTestConcurrency: 10,
      loadTestTimeoutMs: 30000,
      theme: 'ferro-dark',
    })
    expect(await screen.findByText('Settings saved')).toBeInTheDocument()
  })

  it('applies the saved theme on startup and persists a theme change on save', async () => {
    settings = { ...DEFAULT_SETTINGS, theme: 'nord' }
    await renderWorkspace()
    await useSettingsStore.getState().load()

    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('nord')
    })
    expect(document.documentElement).toHaveClass('dark')

    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }))
    const dialog = await screen.findByRole('dialog', { name: 'Settings' })
    await waitFor(() => {
      expect(within(dialog).getByRole('radio', { name: 'Nord' })).toBeChecked()
    })

    fireEvent.click(within(dialog).getByRole('radio', { name: 'GitHub Light' }))
    expect(document.documentElement.dataset.theme).toBe('github-light')
    expect(document.documentElement).not.toHaveClass('dark')
    expect(document.documentElement.style.colorScheme).toBe('light')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save settings' }))
    await waitFor(() => {
      expect(settingsSaves).toHaveLength(1)
    })
    expect(settingsSaves[0]).toMatchObject({ theme: 'github-light' })
    expect(await screen.findByText('Settings saved')).toBeInTheDocument()
    expect(document.documentElement.dataset.theme).toBe('github-light')
    await waitFor(() => {
      expect(document.querySelector('[data-sonner-toaster]')).toHaveAttribute(
        'data-sonner-theme',
        'light',
      )
    })
  })

  it('previews themes and restores the saved theme on cancel, Escape and backdrop dismiss', async () => {
    settings = { ...DEFAULT_SETTINGS, theme: 'nord' }
    await renderWorkspace()
    await useSettingsStore.getState().load()
    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('nord')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }))
    let dialog = await screen.findByRole('dialog', { name: 'Settings' })
    await waitFor(() => {
      expect(within(dialog).getByRole('radio', { name: 'Nord' })).toBeChecked()
    })

    fireEvent.click(within(dialog).getByRole('radio', { name: 'Dracula' }))
    expect(document.documentElement.dataset.theme).toBe('dracula')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog', { name: 'Settings' })).not.toBeInTheDocument()
    expect(document.documentElement.dataset.theme).toBe('nord')

    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }))
    dialog = await screen.findByRole('dialog', { name: 'Settings' })
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Tokyo Night' }))
    expect(document.documentElement.dataset.theme).toBe('tokyo-night')
    fireEvent.keyDown(within(dialog).getByRole('radio', { name: 'Tokyo Night' }), {
      key: 'Escape',
    })
    expect(screen.queryByRole('dialog', { name: 'Settings' })).not.toBeInTheDocument()
    expect(document.documentElement.dataset.theme).toBe('nord')

    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }))
    dialog = await screen.findByRole('dialog', { name: 'Settings' })
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Catppuccin Mocha' }))
    expect(document.documentElement.dataset.theme).toBe('catppuccin-mocha')
    fireEvent.mouseDown(dialog.parentElement!)
    expect(screen.queryByRole('dialog', { name: 'Settings' })).not.toBeInTheDocument()
    expect(document.documentElement.dataset.theme).toBe('nord')
  })

  it('previews Ferro Dark on restore defaults and cancel returns to the saved theme', async () => {
    settings = { ...DEFAULT_SETTINGS, theme: 'github-light' }
    await renderWorkspace()
    await useSettingsStore.getState().load()
    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('github-light')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }))
    const dialog = await screen.findByRole('dialog', { name: 'Settings' })
    await waitFor(() => {
      expect(within(dialog).getByRole('radio', { name: 'GitHub Light' })).toBeChecked()
    })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore defaults' }))
    expect(within(dialog).getByRole('radio', { name: 'Ferro Dark' })).toBeChecked()
    expect(document.documentElement.dataset.theme).toBe('ferro-dark')
    expect(document.documentElement).toHaveClass('dark')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(document.documentElement.dataset.theme).toBe('github-light')
    expect(document.documentElement).not.toHaveClass('dark')
  })

  it('runs a load test from the request toolbar and renders the result', async () => {
    await useRequestStore.getState().setUrl(REQUEST.url)
    await renderWorkspace()

    fireEvent.click(screen.getByRole('button', { name: 'Run load test' }))
    const dialog = await screen.findByRole('dialog', { name: 'Load test' })
    const requests = within(dialog).getByLabelText('Load test requests')
    fireEvent.change(requests, { target: { value: '4' } })
    fireEvent.change(within(dialog).getByLabelText('Load test concurrency'), {
      target: { value: '2' },
    })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Start load test' }))

    await waitFor(() => {
      expect(loadTestInputs).toHaveLength(1)
    })
    expect(loadTestInputs[0]).toMatchObject({
      requests: 4,
      concurrency: 2,
      timeoutMs: 30000,
      followRedirects: true,
    })
    const sentRequest = loadTestInputs[0]?.request as RequestFile | undefined
    expect(sentRequest?.url).toBe(REQUEST.url)

    expect(await within(dialog).findByText('Requests / s')).toBeInTheDocument()
    expect(within(dialog).getByText('16.0')).toBeInTheDocument()
    expect(within(dialog).getByText('× 4')).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument()
  })

  it('cancels an active load test', async () => {
    holdLoadTest = true
    await renderWorkspace()

    fireEvent.click(screen.getByRole('button', { name: 'Run load test' }))
    const dialog = await screen.findByRole('dialog', { name: 'Load test' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Start load test' }))

    const cancel = await within(dialog).findByRole('button', { name: 'Cancel run' })
    await waitFor(() => {
      expect(cancel).toBeEnabled()
    })
    fireEvent.click(cancel)

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('loadtest_cancel', { runId: 'run-1' })
    })
    expect(cancelledRuns).toEqual(['run-1'])
  })
})
