import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ChangeEvent } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SnippetResult, TemplateResult } from '@/types'
import { useRequestStore } from '@/stores/requestStore'
import { useResponseStore } from '@/stores/responseStore'
import { useSaveStore } from '@/stores/saveStore'
import { useTabsStore } from '@/stores/tabsStore'
import { useUiStore } from '@/stores/uiStore'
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
      language?: string
    }) =>
      React.createElement('textarea', {
        'aria-label': props.ariaLabel ?? 'Code editor',
        'data-language': props.language ?? 'text',
        readOnly: props.readOnly,
        value: props.value,
        onChange: (event: ChangeEvent<HTMLTextAreaElement>) => props.onChange?.(event.target.value),
      }),
  }
})

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)
const openMock = vi.mocked(open)

class ResizeObserverMock {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {}
  }

  return value as Record<string, unknown>
}

function commandCalls(command: string): number {
  return invokeMock.mock.calls.filter(([name]) => name === command).length
}

function inputArg(args: unknown): Record<string, unknown> {
  return asRecord(asRecord(args).input)
}

function makeTemplateResult(): TemplateResult {
  const draft = useRequestStore.getState().draft
  return {
    request: {
      ...draft,
      url: 'https://staging.test/users',
      headers: [{ key: 'Authorization', value: 'Bearer ********', enabled: true }],
      params: [
        { key: 'page', value: '2', enabled: true },
        { key: 'skip', value: 'yes', enabled: false },
      ],
      body: { type: 'json', raw: '{"name":"Ferro"}' },
    },
    environment: 'staging',
    used: [
      { name: 'baseUrl', secret: false },
      { name: 'token', secret: true },
    ],
    missing: ['tenant'],
  }
}

function makeSnippetResult(input: Record<string, unknown>): SnippetResult {
  const language =
    input.language === 'python' || input.language === 'javascript' ? input.language : 'curl'
  const redacted = input.redactSecrets !== false

  return {
    language,
    code: `code-${language}-${redacted ? 'redacted' : 'plain'}`,
    environment: 'staging',
    used: [{ name: 'baseUrl', secret: false }],
    missing: ['tenant'],
    redacted,
  }
}

function installBackend(): void {
  invokeMock.mockImplementation((command, args) => {
    switch (command) {
      case 'template_resolve':
        return Promise.resolve(makeTemplateResult())
      case 'codegen_snippet':
        return Promise.resolve(makeSnippetResult(inputArg(args)))
      case 'http_send':
        return Promise.reject(new Error('send must not run while a dialog is open'))
      default:
        return Promise.reject(new Error(`Unexpected command: ${command}`))
    }
  })
}

async function openPreview(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: 'Preview resolved request' }))
  return screen.findByRole('dialog', { name: 'Resolved request preview' })
}

async function openSnippets(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: 'Generate code snippet' }))
  return screen.findByRole('dialog', { name: 'Code snippet' })
}

describe('template preview and snippets', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    listenMock.mockReset()
    openMock.mockReset()

    useTabsStore.getState().reset()
    useRequestStore.getState().reset()
    useResponseStore.getState().reset()
    useSaveStore.getState().reset()
    useUiStore.getState().reset()

    vi.stubGlobal('ResizeObserver', ResizeObserverMock)
    listenMock.mockResolvedValue(() => undefined)
  })

  it('previews the resolved request with masked secrets and missing variables', async () => {
    useRequestStore.getState().setUrl('{{baseUrl}}/users')
    useRequestStore
      .getState()
      .setHeaders([{ key: 'Authorization', value: 'Bearer {{token}}', enabled: true }])
    installBackend()
    render(<App />)

    const dialog = await openPreview()

    expect(await within(dialog).findByText('https://staging.test/users')).toBeInTheDocument()
    expect(within(dialog).getByText('Environment: staging')).toBeInTheDocument()
    expect(within(dialog).getByText(/Environment secrets are masked as \*{8}/)).toBeInTheDocument()
    expect(within(dialog).getByText('baseUrl')).toBeInTheDocument()
    expect(within(dialog).getByText('token')).toBeInTheDocument()
    expect(within(dialog).getByText('Missing environment variables')).toBeInTheDocument()
    expect(within(dialog).getByText('tenant')).toBeInTheDocument()
    expect(within(dialog).getByText('Authorization')).toBeInTheDocument()
    expect(within(dialog).getByText('Bearer ********')).toBeInTheDocument()
    expect(within(dialog).getByText('page')).toBeInTheDocument()
    expect(within(dialog).queryByText('skip')).not.toBeInTheDocument()
    expect(within(dialog).getByText('{"name":"Ferro"}')).toBeInTheDocument()

    const call = invokeMock.mock.calls.find(([name]) => name === 'template_resolve')
    expect(call).toBeDefined()
    expect(inputArg(call?.[1])).not.toHaveProperty('environment')
  })

  it('shows preview errors and retries', async () => {
    let attempts = 0
    invokeMock.mockImplementation((command) => {
      if (command !== 'template_resolve') {
        return Promise.reject(new Error(`Unexpected command: ${command}`))
      }

      attempts += 1
      if (attempts === 1) {
        return Promise.reject({ code: 'NOT_FOUND', message: 'Environment was not found' })
      }

      return Promise.resolve(makeTemplateResult())
    })
    render(<App />)

    const dialog = await openPreview()
    expect(
      await within(dialog).findByText('NOT_FOUND: Environment was not found'),
    ).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }))
    expect(await within(dialog).findByText('https://staging.test/users')).toBeInTheDocument()
    expect(attempts).toBe(2)
  })

  it('generates snippets for each language and toggles redaction', async () => {
    useRequestStore.getState().setUrl('{{baseUrl}}/users')
    installBackend()
    render(<App />)

    const dialog = await openSnippets()
    const code = await within(dialog).findByLabelText('Generated code snippet')
    await waitFor(() => {
      expect(code).toHaveValue('code-curl-redacted')
    })
    expect(code).toHaveAttribute('data-language', 'shell')
    expect(within(dialog).getByText('Environment: staging')).toBeInTheDocument()
    expect(within(dialog).getByText('Missing environment variables')).toBeInTheDocument()
    expect(within(dialog).getByText('tenant')).toBeInTheDocument()

    let call = invokeMock.mock.calls.find(([name]) => name === 'codegen_snippet')
    expect(inputArg(call?.[1])).toMatchObject({
      language: 'curl',
      redactSecrets: true,
    })
    expect(inputArg(call?.[1])).not.toHaveProperty('environment')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Python' }))
    await waitFor(() => {
      expect(within(dialog).getByLabelText('Generated code snippet')).toHaveValue(
        'code-python-redacted',
      )
    })
    expect(within(dialog).getByLabelText('Generated code snippet')).toHaveAttribute(
      'data-language',
      'python',
    )

    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Redact secrets' }))
    await waitFor(() => {
      expect(within(dialog).getByLabelText('Generated code snippet')).toHaveValue(
        'code-python-plain',
      )
    })
    expect(
      within(dialog).getByText('Redaction is off. This snippet can contain real secrets.'),
    ).toBeInTheDocument()

    const snippetCalls = invokeMock.mock.calls.filter(([name]) => name === 'codegen_snippet')
    call = snippetCalls[snippetCalls.length - 1]
    expect(inputArg(call?.[1])).toMatchObject({
      language: 'python',
      redactSecrets: false,
    })
  })

  it('reports when redaction is on but no credential-like values matched', async () => {
    useRequestStore.getState().setUrl('https://api.test/users')
    invokeMock.mockImplementation((command, args) => {
      if (command === 'template_resolve') {
        return Promise.resolve(makeTemplateResult())
      }

      if (command === 'codegen_snippet') {
        return Promise.resolve({ ...makeSnippetResult(inputArg(args)), redacted: false })
      }

      return Promise.reject(new Error(`Unexpected command: ${command}`))
    })
    render(<App />)

    const dialog = await openSnippets()
    await within(dialog).findByLabelText('Generated code snippet')
    expect(
      await within(dialog).findByText(
        'Redaction is on — no known secrets or credential-like fields matched',
      ),
    ).toBeInTheDocument()
  })

  it('generates a snippet from the active scratch draft URL', async () => {
    installBackend()
    render(<App />)

    fireEvent.change(screen.getByLabelText('Request URL'), {
      target: { value: 'https://scratch.test/users?page=2' },
    })

    const dialog = await openSnippets()
    const code = await within(dialog).findByLabelText('Generated code snippet')
    await waitFor(() => {
      expect(code).toHaveValue('code-curl-redacted')
    })

    const call = invokeMock.mock.calls.find(([name]) => name === 'codegen_snippet')
    expect(inputArg(call?.[1]).request).toMatchObject({
      url: 'https://scratch.test/users',
      params: [{ key: 'page', value: '2', enabled: true }],
    })

    fireEvent.click(within(dialog).getByRole('button', { name: 'JavaScript' }))
    await waitFor(() => {
      expect(within(dialog).getByLabelText('Generated code snippet')).toHaveAttribute(
        'data-language',
        'javascript',
      )
    })
  })

  it('shows snippet errors and retries', async () => {
    let attempts = 0
    invokeMock.mockImplementation((command, args) => {
      if (command !== 'codegen_snippet') {
        return Promise.reject(new Error(`Unexpected command: ${command}`))
      }

      attempts += 1
      if (attempts === 1) {
        return Promise.reject({
          code: 'INVALID_INPUT',
          message: 'Binary bodies are not supported in snippets',
        })
      }

      return Promise.resolve(makeSnippetResult(inputArg(args)))
    })
    render(<App />)

    const dialog = await openSnippets()
    expect(
      await within(dialog).findByText('INVALID_INPUT: Binary bodies are not supported in snippets'),
    ).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }))
    await waitFor(() => {
      expect(within(dialog).getByLabelText('Generated code snippet')).toHaveValue(
        'code-curl-redacted',
      )
    })
    expect(attempts).toBe(2)
  })

  it('blocks request hotkeys while a snippet dialog is open', async () => {
    useRequestStore.getState().setUrl('https://api.test/users')
    installBackend()
    render(<App />)

    await openSnippets()
    await screen.findByLabelText('Generated code snippet')

    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true })

    await waitFor(() => {
      expect(commandCalls('codegen_snippet')).toBe(1)
    })
    expect(commandCalls('http_send')).toBe(0)
  })
})
