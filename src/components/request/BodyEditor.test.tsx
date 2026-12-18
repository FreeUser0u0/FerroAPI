import { open } from '@tauri-apps/plugin-dialog'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ChangeEvent } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceFileRef, WorkspaceInfo } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { relativizeFile } from '@/lib/tauri/workspace'
import { useRequestStore } from '@/stores/requestStore'
import { useTabsStore } from '@/stores/tabsStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { toast } from 'sonner'
import { BodyEditor } from './BodyEditor'

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
}))

vi.mock('@/lib/tauri/workspace', () => ({
  relativizeFile: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  },
}))

vi.mock('./CodeEditor', async () => {
  const React = await import('react')

  return {
    CodeEditor: (props: {
      value: string
      ariaLabel?: string
      language?: string
      onChange?: (value: string) => void
    }) =>
      React.createElement('textarea', {
        'aria-label': props.ariaLabel ?? 'Code editor',
        'data-language': props.language ?? 'text',
        value: props.value,
        onChange: (event: ChangeEvent<HTMLTextAreaElement>) => props.onChange?.(event.target.value),
      }),
  }
})

const openMock = vi.mocked(open)
const relativizeFileMock = vi.mocked(relativizeFile)
const toastErrorMock = vi.mocked(toast.error)

const workspaceInfo: WorkspaceInfo = {
  root: 'C:\\Dev\\workspace',
  name: 'workspace',
  initialized: false,
}

const fileRef: WorkspaceFileRef = {
  relative: 'assets/logo.png',
  name: 'logo.png',
  size: 2048,
  mime: 'image/png',
}

function setWorkspaceOpen(open: boolean): void {
  useWorkspaceStore.setState({ info: open ? workspaceInfo : null })
}

function renderEditor(workspaceOpen = true) {
  useTabsStore.getState().reset()
  useRequestStore.getState().reset()
  useWorkspaceStore.getState().reset()
  setWorkspaceOpen(workspaceOpen)
  return render(<BodyEditor />)
}

describe('BodyEditor file bodies', () => {
  beforeEach(() => {
    openMock.mockReset()
    relativizeFileMock.mockReset()
    toastErrorMock.mockReset()
  })

  it('requires a workspace before choosing a binary body file', async () => {
    renderEditor(false)

    fireEvent.click(screen.getByRole('button', { name: 'Binary' }))

    const choose = screen.getByRole('button', { name: 'Choose file' })
    expect(choose).toBeDisabled()
    expect(screen.getByText('Open a workspace to choose a body file.')).toBeInTheDocument()
    expect(openMock).not.toHaveBeenCalled()
  })

  it('chooses and shows a binary body file relative to the workspace', async () => {
    openMock.mockResolvedValue('C:\\Dev\\workspace\\assets\\logo.png')
    relativizeFileMock.mockResolvedValue(fileRef)
    renderEditor()

    fireEvent.click(screen.getByRole('button', { name: 'Binary' }))
    fireEvent.click(screen.getByRole('button', { name: 'Choose file' }))

    await waitFor(() => {
      expect(useRequestStore.getState().draft.body).toEqual({
        type: 'binary',
        filePath: 'assets/logo.png',
      })
    })
    expect(openMock).toHaveBeenCalledWith({
      multiple: false,
      directory: false,
      title: 'Choose a request body file',
    })
    expect(relativizeFileMock).toHaveBeenCalledWith('C:\\Dev\\workspace\\assets\\logo.png')
    expect(screen.getByText('assets/logo.png')).toBeInTheDocument()
    expect(screen.getByText('2 KB · image/png')).toBeInTheDocument()

    openMock.mockResolvedValueOnce(null)
    fireEvent.click(screen.getByRole('button', { name: 'Change file' }))

    await waitFor(() => {
      expect(openMock).toHaveBeenCalledTimes(2)
    })
    expect(useRequestStore.getState().draft.body).toEqual({
      type: 'binary',
      filePath: 'assets/logo.png',
    })
  })

  it('reports relative-path failures for chosen files', async () => {
    openMock.mockResolvedValue('C:\\Dev\\outside\\secret.bin')
    relativizeFileMock.mockRejectedValue(
      new IpcError({
        code: 'PATH_NOT_ALLOWED',
        message: 'The file must be inside the workspace',
        detail: 'secret.bin',
      }),
    )
    renderEditor()

    fireEvent.click(screen.getByRole('button', { name: 'Binary' }))
    fireEvent.click(screen.getByRole('button', { name: 'Choose file' }))

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith(
        'PATH_NOT_ALLOWED: The file must be inside the workspace',
        { description: 'secret.bin' },
      )
    })
    expect(useRequestStore.getState().draft.body).toEqual({ type: 'binary', filePath: '' })
    expect(screen.getByText('No file chosen')).toBeInTheDocument()
  })

  it('adds, edits, switches and removes multipart parts', async () => {
    openMock.mockResolvedValue('C:\\Dev\\workspace\\assets\\logo.png')
    relativizeFileMock.mockResolvedValue(fileRef)
    renderEditor()

    fireEvent.click(screen.getByRole('button', { name: 'Multipart' }))
    expect(
      screen.getByText(
        'No multipart fields yet. Add a text field or a file part to build a multipart body.',
      ),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Add text field' }))
    fireEvent.change(screen.getByLabelText('Multipart field 1 key'), {
      target: { value: 'caption' },
    })
    fireEvent.change(screen.getByLabelText('Multipart field 1 value'), {
      target: { value: 'hello' },
    })

    expect(useRequestStore.getState().draft.body).toEqual({
      type: 'multipart',
      fields: [{ key: 'caption', value: 'hello', enabled: true, kind: 'text' }],
    })

    fireEvent.click(screen.getByRole('button', { name: 'Add file part' }))
    fireEvent.change(screen.getByLabelText('Multipart field 2 key'), {
      target: { value: 'upload' },
    })
    fireEvent.click(
      within(screen.getByLabelText('Multipart field 2 key').parentElement!).getByRole('button', {
        name: 'Choose',
      }),
    )

    await waitFor(() => {
      expect(useRequestStore.getState().draft.body).toEqual({
        type: 'multipart',
        fields: [
          { key: 'caption', value: 'hello', enabled: true, kind: 'text' },
          {
            key: 'upload',
            value: '',
            enabled: true,
            kind: 'file',
            filePath: 'assets/logo.png',
          },
        ],
      })
    })
    expect(openMock).toHaveBeenCalledTimes(1)
    expect(relativizeFileMock).toHaveBeenCalledWith('C:\\Dev\\workspace\\assets\\logo.png')
    expect(screen.getByText('logo.png')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Enable multipart field 2'))
    expect(useRequestStore.getState().draft.body).toEqual({
      type: 'multipart',
      fields: [
        { key: 'caption', value: 'hello', enabled: true, kind: 'text' },
        {
          key: 'upload',
          value: '',
          enabled: false,
          kind: 'file',
          filePath: 'assets/logo.png',
        },
      ],
    })

    fireEvent.change(screen.getByLabelText('Multipart field 1 kind'), {
      target: { value: 'file' },
    })
    const converted = useRequestStore.getState().draft.body
    expect(converted.type === 'multipart' ? converted.fields[0] : null).toEqual({
      key: 'caption',
      value: '',
      enabled: true,
      kind: 'file',
      filePath: '',
    })

    fireEvent.click(screen.getByRole('button', { name: 'Remove multipart field 1' }))
    expect(useRequestStore.getState().draft.body).toEqual({
      type: 'multipart',
      fields: [
        {
          key: 'upload',
          value: '',
          enabled: false,
          kind: 'file',
          filePath: 'assets/logo.png',
        },
      ],
    })
  })

  it('gates file parts until a workspace is open', () => {
    renderEditor(false)

    fireEvent.click(screen.getByRole('button', { name: 'Multipart' }))

    expect(screen.getByRole('button', { name: 'Add file part' })).toBeDisabled()
    expect(
      screen.getByText('Open a workspace to add file parts or choose files.'),
    ).toBeInTheDocument()

    act(() => setWorkspaceOpen(true))
    expect(screen.getByRole('button', { name: 'Add file part' })).toBeEnabled()
  })
})

describe('BodyEditor GraphQL bodies', () => {
  beforeEach(() => {
    openMock.mockReset()
    relativizeFileMock.mockReset()
    toastErrorMock.mockReset()
  })

  it('converts raw body text into the query and edits all GraphQL fields', () => {
    renderEditor()

    fireEvent.click(screen.getByRole('button', { name: 'JSON' }))
    fireEvent.change(screen.getByLabelText('Request body'), {
      target: { value: 'query { viewer { id } }' },
    })
    expect(useRequestStore.getState().draft.body).toEqual({
      type: 'json',
      raw: 'query { viewer { id } }',
    })

    fireEvent.click(screen.getByRole('button', { name: 'GraphQL' }))
    expect(useRequestStore.getState().draft.body).toEqual({
      type: 'graphql',
      query: 'query { viewer { id } }',
      variables: '',
      operationName: '',
    })

    const queryEditor = screen.getByLabelText('GraphQL query')
    const variablesEditor = screen.getByLabelText('GraphQL variables')
    expect(queryEditor).toHaveValue('query { viewer { id } }')
    expect(queryEditor).toHaveAttribute('data-language', 'graphql')
    expect(variablesEditor).toHaveAttribute('data-language', 'json')
    expect(screen.getByLabelText('GraphQL operation name')).toHaveValue('')

    fireEvent.change(queryEditor, {
      target: { value: 'query Viewer($id: ID!) { viewer(id: $id) { id } }' },
    })
    fireEvent.change(variablesEditor, { target: { value: '{ "id": 1 }' } })
    fireEvent.change(screen.getByLabelText('GraphQL operation name'), {
      target: { value: 'Viewer' },
    })

    expect(useRequestStore.getState().draft.body).toEqual({
      type: 'graphql',
      query: 'query Viewer($id: ID!) { viewer(id: $id) { id } }',
      variables: '{ "id": 1 }',
      operationName: 'Viewer',
    })

    fireEvent.change(screen.getByLabelText('GraphQL operation name'), {
      target: { value: '' },
    })
    expect(useRequestStore.getState().draft.body).toEqual({
      type: 'graphql',
      query: 'query Viewer($id: ID!) { viewer(id: $id) { id } }',
      variables: '{ "id": 1 }',
      operationName: '',
    })
  })

  it('defaults fields from non-raw bodies and switches away cleanly', () => {
    renderEditor()

    fireEvent.click(screen.getByRole('button', { name: 'Form URL encoded' }))
    fireEvent.click(screen.getByRole('button', { name: 'GraphQL' }))
    expect(useRequestStore.getState().draft.body).toEqual({
      type: 'graphql',
      query: '',
      variables: '',
      operationName: '',
    })

    fireEvent.change(screen.getByLabelText('GraphQL query'), {
      target: { value: 'query { viewer { id } }' },
    })
    fireEvent.change(screen.getByLabelText('GraphQL variables'), {
      target: { value: '{}' },
    })
    fireEvent.change(screen.getByLabelText('GraphQL operation name'), {
      target: { value: 'Viewer' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Text' }))
    expect(useRequestStore.getState().draft.body).toEqual({
      type: 'text',
      raw: 'query { viewer { id } }',
    })
    expect(screen.queryByLabelText('GraphQL query')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'GraphQL' }))
    expect(useRequestStore.getState().draft.body).toEqual({
      type: 'graphql',
      query: 'query { viewer { id } }',
      variables: '',
      operationName: '',
    })
  })
})
