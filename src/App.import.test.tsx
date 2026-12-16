import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ImportApplyInput,
  ImportPreview,
  ImportResult,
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
const openMock = vi.mocked(open)
const listenMock = vi.mocked(listen)

const ROOT = 'C:\\Dev\\stage2'
const USERS_PATH = 'imports/users.ferro.json'

const workspaceInfo: WorkspaceInfo = {
  root: ROOT,
  name: 'stage2',
  initialized: false,
}

const baseNodes: TreeNode[] = [
  {
    path: 'imports',
    name: 'imports',
    kind: 'folder',
    children: [{ path: 'imports/existing.ferro.json', name: 'existing', kind: 'request' }],
  },
]

function makeTree(nodes: TreeNode[]): WorkspaceTree {
  return {
    root: ROOT,
    name: 'stage2',
    nodes,
    requestCount: nodes.length,
    scannedAt: 1,
  }
}

let currentTree: WorkspaceTree = makeTree(baseNodes)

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

function makeLoaded(path: string, name: string): LoadedRequest {
  return {
    path,
    name,
    hash: `hash-${path}`,
    modifiedAt: 1,
    request: makeRequest('https://api.test/imported'),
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

const curlPreview: ImportPreview = {
  importId: 'text-1',
  format: 'curl',
  sourceName: 'Pasted cURL',
  requestCount: 2,
  folderCount: 1,
  environments: ['Staging'],
  warnings: [{ path: 'imports', message: 'One request was skipped' }],
  nodes: [
    {
      path: 'imports',
      name: 'imports',
      kind: 'folder',
      children: [
        { path: USERS_PATH, name: 'users', kind: 'request' },
        { path: 'imports/orders.ferro.json', name: 'orders', kind: 'request' },
      ],
    },
  ],
}

const applyResult: ImportResult = {
  created: 2,
  overwritten: 1,
  skipped: 0,
  environments: ['Staging'],
  errors: [],
  firstRequest: USERS_PATH,
}

interface BackendOptions {
  previewText?: (text: string, kind: string | null) => Promise<ImportPreview>
  previewFile?: (path: string) => Promise<ImportPreview>
  apply?: (input: ImportApplyInput) => Promise<ImportResult>
}

let applyInputs: ImportApplyInput[] = []
let cancelIds: string[] = []

function installBackend(options: BackendOptions = {}): void {
  invokeMock.mockImplementation((command, args) => {
    switch (command) {
      case 'workspace_restore':
        return Promise.resolve(workspaceInfo)
      case 'workspace_tree':
        return Promise.resolve(currentTree)
      case 'workspace_close':
        return Promise.resolve(null)
      case 'request_load': {
        const path = stringArg(args, 'path')
        const name = path.slice(path.lastIndexOf('/') + 1).replace(/\.ferro\.json$/i, '')
        return Promise.resolve(makeLoaded(path, name))
      }
      case 'import_preview_file': {
        const path = stringArg(args, 'path')
        return options.previewFile
          ? options.previewFile(path)
          : Promise.resolve({
              importId: 'file-1',
              format: 'postman' as const,
              sourceName: 'collection.json',
              requestCount: 1,
              folderCount: 0,
              environments: [],
              warnings: [],
              nodes: [{ path: USERS_PATH, name: 'users', kind: 'request' as const }],
            })
      }
      case 'import_preview_text':
        return options.previewText
          ? options.previewText(
              stringArg(args, 'text'),
              (asRecord(args).kind as string | null) ?? null,
            )
          : Promise.resolve(curlPreview)
      case 'import_apply': {
        const input = asRecord(args).input as ImportApplyInput
        applyInputs.push(input)
        return options.apply ? options.apply(input) : Promise.resolve(applyResult)
      }
      case 'import_cancel': {
        const importId = stringArg(args, 'importId')
        cancelIds.push(importId)
        return Promise.resolve(true)
      }
      case 'import_destination':
        return Promise.resolve({ path: 'imports', name: 'imports' })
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

function openImportDialog(): HTMLElement {
  fireEvent.click(screen.getByRole('button', { name: 'Import…' }))
  return screen.getByRole('dialog', { name: 'Import' })
}

describe('import dialog', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    openMock.mockReset()
    listenMock.mockReset()
    applyInputs = []
    cancelIds = []
    currentTree = makeTree(baseNodes)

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

  it('previews pasted text, applies it to a folder and opens the first request', async () => {
    currentTree = makeTree([
      {
        path: 'imports',
        name: 'imports',
        kind: 'folder',
        children: [
          { path: 'imports/existing.ferro.json', name: 'existing', kind: 'request' },
          { path: USERS_PATH, name: 'users', kind: 'request' },
        ],
      },
    ])
    const apply = async (): Promise<ImportResult> => applyResult

    await renderWorkspace({ apply })
    const dialog = openImportDialog()

    fireEvent.change(within(dialog).getByLabelText('Import source text'), {
      target: { value: 'curl https://api.test/imported' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview text' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('import_preview_text', {
        text: 'curl https://api.test/imported',
        kind: null,
      })
    })

    expect(within(dialog).getByText('cURL command')).toBeInTheDocument()
    expect(within(dialog).getByText('Pasted cURL')).toBeInTheDocument()
    expect(within(dialog).getByText('1 warning')).toBeInTheDocument()
    expect(within(dialog).getByText(/One request was skipped/)).toBeInTheDocument()
    expect(within(dialog).getByText('users')).toBeInTheDocument()

    fireEvent.change(within(dialog).getByLabelText('Import destination folder'), {
      target: { value: 'imports' },
    })
    fireEvent.click(within(dialog).getByRole('radio', { name: /Overwrite existing/ }))

    const environmentToggle = within(dialog).getByRole('checkbox', {
      name: 'Include environments',
    })
    expect(environmentToggle).toBeChecked()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Import 2 requests' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('import_apply', {
        input: {
          importId: 'text-1',
          destination: 'imports',
          policy: 'overwrite',
          includeEnvironments: true,
        },
      })
    })
    expect(applyInputs).toEqual([
      {
        importId: 'text-1',
        destination: 'imports',
        policy: 'overwrite',
        includeEnvironments: true,
      },
    ])

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Import' })).not.toBeInTheDocument()
    })
    expect(invokeMock).toHaveBeenCalledWith('request_load', { path: USERS_PATH })
    expect(await screen.findByRole('tab', { name: 'users' })).toBeInTheDocument()
    expect(
      screen.getByText('Import finished: 2 created, 1 overwritten, 1 environment imported'),
    ).toBeInTheDocument()
    expect(cancelIds).toEqual([])
  })

  it('previews a file, cancels replaced previews and resolves a browsed destination', async () => {
    await renderWorkspace()
    const dialog = openImportDialog()

    openMock.mockResolvedValueOnce('C:\\Dev\\stage2\\collection.json')
    fireEvent.click(within(dialog).getByRole('button', { name: /Choose file/ }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('import_preview_file', {
        path: 'C:\\Dev\\stage2\\collection.json',
      })
    })
    expect(within(dialog).getByText('Postman collection')).toBeInTheDocument()
    expect(within(dialog).getByText('collection.json')).toBeInTheDocument()

    openMock.mockResolvedValueOnce('C:\\Dev\\stage2\\imports')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Browse…' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('import_destination', {
        path: 'C:\\Dev\\stage2\\imports',
      })
    })
    await waitFor(() => {
      expect(within(dialog).getByLabelText('Import destination folder')).toHaveValue('imports')
    })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Choose another source' }))
    await waitFor(() => {
      expect(cancelIds).toContain('file-1')
    })
    expect(within(dialog).getByLabelText('Import source text')).toBeInTheDocument()

    fireEvent.change(within(dialog).getByLabelText('Import source text'), {
      target: { value: 'openapi: 3.0.0' },
    })
    const textPreview: ImportPreview = {
      importId: 'text-2',
      format: 'openapi',
      sourceName: 'Pasted text',
      requestCount: 1,
      folderCount: 0,
      environments: [],
      warnings: [],
      nodes: [],
    }
    invokeMock.mockImplementationOnce(() => Promise.resolve(textPreview))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview text' }))

    expect(await within(dialog).findByText('OpenAPI')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close import' }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Import' })).not.toBeInTheDocument()
    })
    expect(cancelIds).toContain('text-2')
  })

  it('shows parse errors for a source and keeps the dialog open', async () => {
    await renderWorkspace({
      previewText: async () => {
        throw {
          code: 'PARSE',
          message: 'Could not parse the cURL command',
          detail: 'Unexpected token',
        }
      },
    })
    const dialog = openImportDialog()

    fireEvent.change(within(dialog).getByLabelText('Import source text'), {
      target: { value: 'curl --bad' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview text' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'PARSE: Could not parse the cURL command (Unexpected token)',
    )
    expect(screen.getByRole('dialog', { name: 'Import' })).toBeInTheDocument()
  })
})
