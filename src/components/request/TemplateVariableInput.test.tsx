import { useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EnvironmentList, LoadedEnvironment } from '@/types'
import { resetTemplateVariableCache } from '@/lib/templateVariables'
import { useEnvironmentStore } from '@/stores/environmentStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { TemplateVariableInput } from './TemplateVariableInput'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))

const invokeMock = vi.mocked(invoke)

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
} {
  let resolveFn!: (value: T) => void
  let rejectFn!: (reason?: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  return { promise, resolve: resolveFn, reject: rejectFn }
}

const LIST: EnvironmentList = {
  environments: [
    { name: 'Staging', valueCount: 2, secretCount: 1 },
    { name: 'Prod', valueCount: 2, secretCount: 0 },
  ],
  active: 'Staging',
  default: 'Prod',
}

const ENVIRONMENTS: Record<string, LoadedEnvironment> = {
  Staging: {
    name: 'Staging',
    hash: 'h1',
    secretHash: 's1',
    modifiedAt: 1,
    values: [
      { key: 'username', value: 'alice', enabled: true },
      { key: 'host', value: 'staging.test', enabled: true },
    ],
    secrets: [{ key: 'apiToken', value: 'super-secret-token-value', enabled: true }],
  },
  Prod: {
    name: 'Prod',
    hash: 'h2',
    secretHash: null,
    modifiedAt: 1,
    values: [
      { key: 'host', value: 'prod.test', enabled: true },
      { key: 'region', value: 'eu-west', enabled: true },
    ],
    secrets: [],
  },
}

function Harness({
  initial = '',
  ariaLabel = 'Request URL',
  onParentKeyDown,
}: {
  initial?: string
  ariaLabel?: string
  onParentKeyDown?: (event: React.KeyboardEvent) => void
}) {
  const [value, setValue] = useState(initial)
  return (
    <div onKeyDown={onParentKeyDown}>
      <label htmlFor="target">{ariaLabel}</label>
      <TemplateVariableInput
        id="target"
        type="text"
        value={value}
        onValueChange={setValue}
        aria-label={ariaLabel}
      />
    </div>
  )
}

function openWorkspace(): void {
  useWorkspaceStore.setState({
    info: { root: 'C:\\Workspace', name: 'Workspace', initialized: false },
  })
}

function useDefaultEnvironments(): void {
  useEnvironmentStore.setState({
    environments: LIST.environments,
    active: 'Staging',
    defaultEnvironment: 'Prod',
  })
}

function mockCommands(
  handler: (command: string, args?: Record<string, unknown>) => unknown = (command, args) => {
    if (command === 'environment_list') {
      return LIST
    }
    if (command === 'environment_load') {
      return ENVIRONMENTS[String(args?.name)]
    }
    return undefined
  },
): void {
  invokeMock.mockImplementation(async (command, args) => {
    const normalizedArgs =
      typeof args === 'object' &&
      args !== null &&
      !Array.isArray(args) &&
      !(args instanceof ArrayBuffer) &&
      !ArrayBuffer.isView(args)
        ? (args as Record<string, unknown>)
        : undefined
    return handler(String(command), normalizedArgs)
  })
}

describe('TemplateVariableInput completion', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    resetTemplateVariableCache()
    useWorkspaceStore.getState().reset()
    useUiStore.getState().reset()
    useEnvironmentStore.getState().reset()
    openWorkspace()
    useDefaultEnvironments()
    mockCommands()
  })

  it('waits for {{ before loading variables, then lists active and default values with secrets masked', async () => {
    render(<Harness />)
    const input = screen.getByRole('combobox', { name: 'Request URL' })

    expect(invokeMock).not.toHaveBeenCalled()
    expect(input).toHaveAttribute('aria-expanded', 'false')

    fireEvent.change(input, { target: { value: 'https://api.test/{{' } })

    const options = await screen.findAllByRole('option')
    expect(invokeMock).toHaveBeenCalledWith('environment_list', undefined)
    expect(invokeMock).toHaveBeenCalledWith('environment_load', { name: 'Staging' })
    expect(invokeMock).toHaveBeenCalledWith('environment_load', { name: 'Prod' })
    expect(invokeMock).toHaveBeenCalledTimes(3)

    const names = options.map((option) => option.querySelector('span.font-mono')?.textContent ?? '')
    expect(names).toEqual(['apiToken', 'host', 'region', 'username'])
    expect(screen.getByText('alice')).toBeInTheDocument()
    expect(screen.getByText('staging.test')).toBeInTheDocument()
    expect(screen.getByText('eu-west')).toBeInTheDocument()
    expect(screen.queryByText('prod.test')).not.toBeInTheDocument()

    const secretOption = screen.getByRole('option', { name: /apiToken/ })
    expect(within(secretOption).getByText('********')).toBeInTheDocument()
    expect(within(secretOption).getByText('secret')).toBeInTheDocument()
    expect(document.body.innerHTML).not.toContain('super-secret-token-value')
    for (const element of Array.from(document.body.querySelectorAll('*'))) {
      for (const attribute of Array.from(element.attributes)) {
        expect(attribute.value).not.toContain('super-secret-token-value')
      }
    }

    expect(input).toHaveAttribute('aria-expanded', 'true')
    expect(input).toHaveAttribute('aria-autocomplete', 'list')
    expect(input).toHaveAttribute('aria-haspopup', 'listbox')
    const listId = input.getAttribute('aria-controls')
    expect(listId).toBeTruthy()
    expect(screen.getByRole('listbox')).toHaveAttribute('id', listId)
    expect(input.getAttribute('aria-activedescendant')).toMatch(/-option-0$/)
  })

  it('filters as the partial name changes', async () => {
    render(<Harness />)
    const input = screen.getByRole('combobox', { name: 'Request URL' })
    fireEvent.change(input, { target: { value: 'https://api.test/{{' } })
    await screen.findByRole('option', { name: /username/ })

    fireEvent.change(input, { target: { value: 'https://api.test/{{re' } })
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      expect.stringContaining('region'),
    ])
  })

  it('navigates with arrows, accepts with Tab and Enter, and keeps focus in the input', async () => {
    mockCommands((command, args) => {
      if (command === 'environment_list') {
        return { environments: [], active: 'Staging', default: null }
      }
      if (command === 'environment_load') {
        return {
          name: args?.name,
          hash: 'h',
          secretHash: null,
          modifiedAt: 1,
          values: [
            { key: 'gamma', value: 'three', enabled: true },
            { key: 'alpha', value: 'one', enabled: true },
            { key: 'beta', value: 'two', enabled: true },
          ],
          secrets: [],
        }
      }
      return undefined
    })

    render(<Harness />)
    const input = screen.getByRole('combobox', { name: 'Request URL' })

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '{{' } })
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(3))

    const optionIds = screen.getAllByRole('option').map((option) => option.id)
    expect(input).toHaveAttribute('aria-activedescendant', optionIds[0])

    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input).toHaveAttribute('aria-activedescendant', optionIds[1])

    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input).toHaveAttribute('aria-activedescendant', optionIds[2])

    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input).toHaveAttribute('aria-activedescendant', optionIds[0])

    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(input).toHaveAttribute('aria-activedescendant', optionIds[2])

    fireEvent.keyDown(input, { key: 'Tab' })
    await waitFor(() => expect(input).toHaveValue('{{gamma}}'))
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(input).toHaveFocus()
    expect(input).toHaveAttribute('aria-expanded', 'false')

    fireEvent.change(input, { target: { value: '{{be' } })
    await screen.findByRole('option', { name: /beta/ })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(input).toHaveValue('{{beta}}'))
    expect(input).toHaveFocus()
  })

  it('inserts a token at the cursor without removing text after it', async () => {
    render(<Harness />)
    const input = screen.getByRole('combobox', { name: 'Request URL' }) as HTMLInputElement

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'https://api.test/{{us/users' } })
    input.setSelectionRange(21, 21)
    fireEvent.select(input)

    const option = await screen.findByRole('option', { name: /username/ })
    fireEvent.click(option)

    await waitFor(() => expect(input).toHaveValue('https://api.test/{{username}}/users'))
    expect(input).toHaveFocus()
    await waitFor(() => expect(input.selectionStart).toBe(29))
  })

  it('dismisses with Escape without clearing the field or bubbling to parents', async () => {
    const parentKeyDown = vi.fn()
    render(<Harness onParentKeyDown={parentKeyDown} />)
    const input = screen.getByRole('combobox', { name: 'Request URL' })

    input.focus()
    fireEvent.change(input, { target: { value: 'https://api.test/{{us' } })
    await screen.findByRole('option', { name: /username/ })

    fireEvent.keyDown(input, { key: 'Escape' })

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(input).toHaveValue('https://api.test/{{us')
    expect(input).toHaveFocus()
    expect(parentKeyDown).not.toHaveBeenCalled()
  })

  it('shows the empty-state guidance and opens the Environment manager', async () => {
    mockCommands((command) => {
      if (command === 'environment_list') {
        return { environments: [], active: null, default: null }
      }
      return undefined
    })

    render(<Harness />)
    const input = screen.getByRole('combobox', { name: 'Request URL' })
    fireEvent.change(input, { target: { value: '{{' } })

    expect(
      await screen.findByText('No variables available. Add one in the Environment manager.'),
    ).toBeInTheDocument()
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open Environment manager' }))
    expect(useUiStore.getState().environmentManagerOpen).toBe(true)
    expect(screen.queryByText(/No variables available/)).not.toBeInTheDocument()
  })

  it('opens the Environment manager with Enter when no variables are available', async () => {
    mockCommands((command) => {
      if (command === 'environment_list') {
        return { environments: [], active: null, default: null }
      }
      return undefined
    })

    render(<Harness />)
    const input = screen.getByRole('combobox', { name: 'Request URL' })
    input.focus()
    fireEvent.change(input, { target: { value: '{{' } })

    expect(
      await screen.findByText('No variables available. Add one in the Environment manager.'),
    ).toBeInTheDocument()
    expect(screen.getByText('Press Enter to open the Environment manager.')).toBeVisible()

    fireEvent.keyDown(input, { key: 'Enter' })

    expect(useUiStore.getState().environmentManagerOpen).toBe(true)
    expect(screen.queryByText(/No variables available/)).not.toBeInTheDocument()
    expect(input).toHaveFocus()
  })

  it('explains when nothing matches the typed filter', async () => {
    render(<Harness />)
    const input = screen.getByRole('combobox', { name: 'Request URL' })
    fireEvent.change(input, { target: { value: 'https://api.test/{{zzz' } })

    expect(await screen.findByText('No variables match “zzz”.')).toBeInTheDocument()
  })

  it('does not call the backend without a workspace', () => {
    useWorkspaceStore.getState().reset()
    render(<Harness />)
    const input = screen.getByRole('combobox', { name: 'Request URL' })

    fireEvent.change(input, { target: { value: '{{' } })

    expect(invokeMock).not.toHaveBeenCalled()
    expect(
      screen.getByText('No variables available. Add one in the Environment manager.'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open Environment manager' })).toBeDisabled()
  })

  it('shows loading, then a readable error when the backend fails', async () => {
    const failing = deferred<never>()
    invokeMock.mockImplementation((command) => {
      if (command === 'environment_list') {
        return failing.promise
      }
      return Promise.resolve(undefined)
    })

    render(<Harness />)
    const input = screen.getByRole('combobox', { name: 'Request URL' })
    fireEvent.change(input, { target: { value: '{{' } })

    expect(screen.getByRole('status')).toHaveTextContent('Loading variables…')

    failing.reject({ code: 'IO', message: 'Cannot read environments' })
    expect(await screen.findByRole('alert')).toHaveTextContent('IO: Cannot read environments')
    expect(screen.queryByText('Loading variables…')).not.toBeInTheDocument()
  })
})
