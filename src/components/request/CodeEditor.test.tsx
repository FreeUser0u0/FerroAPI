import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EnvironmentList, LoadedEnvironment } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { listEnvironments, loadEnvironment } from '@/lib/tauri/environment'
import { resetTemplateVariableCache } from '@/lib/templateVariables'
import { useEnvironmentStore } from '@/stores/environmentStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { CodeEditor } from './CodeEditor'

vi.mock('@/lib/tauri/environment', () => ({
  listEnvironments: vi.fn(),
  loadEnvironment: vi.fn(),
}))

const listMock = vi.mocked(listEnvironments)
const loadMock = vi.mocked(loadEnvironment)

beforeAll(() => {
  // jsdom does not implement Range layout; CodeMirror measures text ranges asynchronously.
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value: () => [],
  })
})

const LIST: EnvironmentList = {
  environments: [
    { name: 'Staging', valueCount: 2, secretCount: 1 },
    { name: 'Prod', valueCount: 1, secretCount: 0 },
  ],
  active: 'Staging',
  default: 'Prod',
}

const STAGING: LoadedEnvironment = {
  name: 'Staging',
  hash: 'h1',
  secretHash: 's1',
  modifiedAt: 1,
  values: [
    { key: 'host', value: 'staging.test', enabled: true },
    { key: 'path', value: 'users', enabled: true },
  ],
  secrets: [{ key: 'apiToken', value: 'top-secret-value', enabled: true }],
}

const PROD: LoadedEnvironment = {
  name: 'Prod',
  hash: 'h2',
  secretHash: null,
  modifiedAt: 1,
  values: [{ key: 'region', value: 'eu-west', enabled: true }],
  secrets: [],
}

function openWorkspace(root: string | null = 'C:\\Workspace'): void {
  useWorkspaceStore.setState({
    info: root ? { root, name: 'Workspace', initialized: false } : null,
  })
}

function mount(overrides: { value?: string; readOnly?: boolean; completion?: boolean } = {}) {
  const onChange = vi.fn()
  const result = render(
    <CodeEditor
      value={overrides.value ?? ''}
      onChange={onChange}
      ariaLabel="Request body"
      readOnly={overrides.readOnly}
      completion={overrides.completion}
      className="h-40"
    />,
  )
  const editor = result.container.querySelector<HTMLElement>('.cm-editor')
  if (!editor) {
    throw new Error('CodeMirror editor did not render')
  }
  const view = EditorView.findFromDOM(editor)
  if (!view) {
    throw new Error('CodeMirror view was not found')
  }
  return { ...result, view, onChange }
}

function typeAtEnd(view: EditorView, text: string): void {
  act(() => {
    const end = view.state.doc.length
    view.dispatch({
      changes: { from: end, insert: text },
      selection: { anchor: end + text.length },
    })
  })
}

describe('CodeEditor template completion', () => {
  beforeEach(() => {
    listMock.mockReset()
    loadMock.mockReset()
    resetTemplateVariableCache()
    useWorkspaceStore.getState().reset()
    useUiStore.getState().reset()
    useEnvironmentStore.getState().reset()
    openWorkspace()
    useEnvironmentStore.setState({
      environments: LIST.environments,
      active: 'Staging',
      defaultEnvironment: 'Prod',
    })
    listMock.mockResolvedValue(LIST)
    loadMock.mockImplementation(async (name) => (name === 'Staging' ? STAGING : PROD))
  })

  it('opens on {{ in the editor, loads active/default variables once and masks secrets', async () => {
    const { view } = mount()

    expect(listMock).not.toHaveBeenCalled()
    act(() => view.focus())
    typeAtEnd(view, 'https://api.test/{{')

    const options = await screen.findAllByRole('option')
    expect(listMock).toHaveBeenCalledTimes(1)
    expect(loadMock).toHaveBeenCalledWith('Staging')
    expect(loadMock).toHaveBeenCalledWith('Prod')
    expect(listMock).toHaveBeenCalledTimes(1)

    const names = options.map((option) => option.querySelector('span.font-mono')?.textContent ?? '')
    expect(names).toEqual(['apiToken', 'host', 'path', 'region'])

    const secretOption = screen.getByRole('option', { name: /apiToken/ })
    expect(within(secretOption).getByText('********')).toBeVisible()
    expect(within(secretOption).getByText('secret')).toBeInTheDocument()
    expect(document.body.innerHTML).not.toContain('top-secret-value')
    for (const element of Array.from(document.body.querySelectorAll('*'))) {
      for (const attribute of Array.from(element.attributes)) {
        expect(attribute.value).not.toContain('top-secret-value')
      }
    }

    const content = view.contentDOM
    expect(content).toHaveAttribute('aria-autocomplete', 'list')
    expect(content).toHaveAttribute('aria-haspopup', 'listbox')
    expect(content).toHaveAttribute('aria-expanded', 'true')
    const listId = content.getAttribute('aria-controls')
    expect(listId).toBeTruthy()
    expect(screen.getByRole('listbox', { name: 'Environment variables' })).toHaveAttribute(
      'id',
      listId,
    )
    expect(content.getAttribute('aria-activedescendant')).toMatch(/-option-0$/)
  })

  it('filters on the partial token and accepts with Enter without losing focus', async () => {
    const { view, onChange } = mount()
    act(() => view.focus())
    typeAtEnd(view, 'https://api.test/{{pa')

    await screen.findByRole('option', { name: /path/ })
    expect(screen.getAllByRole('option')).toHaveLength(1)

    fireEvent.keyDown(view.contentDOM, { key: 'Enter' })

    await waitFor(() => expect(view.state.doc.toString()).toBe('https://api.test/{{path}}'))
    expect(onChange).toHaveBeenLastCalledWith('https://api.test/{{path}}')
    expect(view.contentDOM).toHaveFocus()
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(view.contentDOM).not.toHaveAttribute('aria-autocomplete')
    const selection = view.state.selection.main
    expect(selection.from).toBe(selection.to)
    expect(selection.head).toBe('https://api.test/{{path}}'.length)
  })

  it('navigates with Arrow keys, accepts with Tab and dismisses with Escape', async () => {
    const { view } = mount()
    act(() => view.focus())
    typeAtEnd(view, '{{')

    await screen.findAllByRole('option')
    const content = view.contentDOM
    const optionId = (index: number) => screen.getAllByRole('option')[index]?.id

    expect(content).toHaveAttribute('aria-activedescendant', optionId(0))

    fireEvent.keyDown(content, { key: 'ArrowDown' })
    expect(content).toHaveAttribute('aria-activedescendant', optionId(1))

    fireEvent.keyDown(content, { key: 'ArrowUp' })
    expect(content).toHaveAttribute('aria-activedescendant', optionId(0))

    fireEvent.keyDown(content, { key: 'ArrowUp' })
    expect(content).toHaveAttribute('aria-activedescendant', optionId(3))

    fireEvent.keyDown(content, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(view.state.doc.toString()).toBe('{{')
    expect(content).toHaveFocus()

    typeAtEnd(view, 'ho')
    await screen.findByRole('option', { name: /host/ })
    expect(screen.getAllByRole('option')).toHaveLength(1)

    fireEvent.keyDown(content, { key: 'Tab' })
    await waitFor(() => expect(view.state.doc.toString()).toBe('{{host}}'))
    expect(content).toHaveFocus()
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('inserts the token at the cursor while keeping trailing text', async () => {
    const { view } = mount({ value: '{{pa suffix' })
    act(() => {
      view.focus()
      view.dispatch({ selection: { anchor: 4 } })
    })

    await screen.findByRole('option', { name: /path/ })
    fireEvent.keyDown(view.contentDOM, { key: 'Enter' })

    await waitFor(() => expect(view.state.doc.toString()).toBe('{{path}} suffix'))
  })

  it('shows the empty-state guidance and opens the Environment manager', async () => {
    listMock.mockResolvedValue({ environments: [], active: null, default: null })
    const { view } = mount()
    act(() => view.focus())
    typeAtEnd(view, '{{')

    expect(
      await screen.findByText('No variables available. Add one in the Environment manager.'),
    ).toBeVisible()
    expect(listMock).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Open Environment manager' }))
    expect(useUiStore.getState().environmentManagerOpen).toBe(true)
    expect(
      screen.queryByText('No variables available. Add one in the Environment manager.'),
    ).not.toBeInTheDocument()
  })

  it('does not call the backend without a workspace', async () => {
    openWorkspace(null)
    const { view } = mount()
    act(() => view.focus())
    typeAtEnd(view, '{{')

    expect(
      await screen.findByText('No variables available. Add one in the Environment manager.'),
    ).toBeVisible()
    expect(listMock).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Open Environment manager' })).toBeDisabled()
    expect(
      screen.queryByText('Press Enter to open the Environment manager.'),
    ).not.toBeInTheDocument()
  })

  it('opens the Environment manager with Enter from the empty state', async () => {
    listMock.mockResolvedValue({ environments: [], active: null, default: null })
    const { view } = mount()
    act(() => view.focus())
    typeAtEnd(view, '{{')

    expect(
      await screen.findByText('No variables available. Add one in the Environment manager.'),
    ).toBeVisible()
    expect(screen.getByText('Press Enter to open the Environment manager.')).toBeVisible()

    fireEvent.keyDown(view.contentDOM, { key: 'Enter' })

    expect(useUiStore.getState().environmentManagerOpen).toBe(true)
    expect(screen.queryByText(/No variables available/)).not.toBeInTheDocument()
    expect(view.contentDOM).toHaveFocus()
  })

  it('shows filtering, loading and error states', async () => {
    let rejectList: ((reason?: unknown) => void) | null = null
    listMock.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectList = reject
        }),
    )
    const { view } = mount()
    act(() => view.focus())
    typeAtEnd(view, '{{')

    expect(screen.getByRole('status')).toHaveTextContent('Loading variables…')
    await act(async () => {
      rejectList?.(new IpcError({ code: 'IO', message: 'Cannot read environments' }))
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('IO: Cannot read environments')
  })

  it('explains when the filter has no matches', async () => {
    const { view } = mount()
    act(() => view.focus())
    typeAtEnd(view, '{{zzz')

    expect(await screen.findByText('No variables match “zzz”.')).toBeVisible()
  })

  it('does not offer completion when read-only or disabled by props', async () => {
    const readonly = mount({ readOnly: true })
    act(() => readonly.view.focus())
    typeAtEnd(readonly.view, '{{')
    expect(listMock).not.toHaveBeenCalled()
    expect(readonly.view.contentDOM).not.toHaveAttribute('aria-autocomplete')
    readonly.unmount()

    const disabled = mount({ completion: false })
    act(() => disabled.view.focus())
    typeAtEnd(disabled.view, '{{')
    expect(listMock).not.toHaveBeenCalled()
    expect(disabled.view.contentDOM).not.toHaveAttribute('aria-autocomplete')
  })
})
