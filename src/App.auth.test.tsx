import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import { fireEvent, render, screen } from '@testing-library/react'
import type { ChangeEvent } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useRequestStore } from '@/stores/requestStore'
import { useResponseStore } from '@/stores/responseStore'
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

class ResizeObserverMock {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function openAuthTab(): void {
  fireEvent.click(screen.getByRole('tab', { name: 'Auth' }))
}

describe('API key auth editor', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    listenMock.mockReset()
    listenMock.mockResolvedValue(() => undefined)
    openMock.mockReset()
    useRequestStore.getState().reset()
    useResponseStore.getState().reset()
    useUiStore.getState().reset()
    vi.stubGlobal('ResizeObserver', ResizeObserverMock)
  })

  it('edits an API key with key, secret value and location', () => {
    render(<App />)
    openAuthTab()

    fireEvent.change(screen.getByLabelText('Auth type'), { target: { value: 'apiKey' } })

    const valueInput = screen.getByLabelText('API key value')
    expect(valueInput).toHaveAttribute('type', 'password')

    fireEvent.change(screen.getByLabelText('API key name'), {
      target: { value: 'X-API-Key' },
    })
    fireEvent.change(valueInput, { target: { value: 'super-secret' } })
    fireEvent.change(screen.getByLabelText('API key location'), {
      target: { value: 'query' },
    })

    expect(useRequestStore.getState().draft.auth).toEqual({
      type: 'apiKey',
      key: 'X-API-Key',
      value: 'super-secret',
      in: 'query',
    })
    expect(screen.getByText(/API key values can use \{\{variables\}\}/)).toBeInTheDocument()
  })

  it('reveals and hides the API key value', () => {
    render(<App />)
    openAuthTab()
    fireEvent.change(screen.getByLabelText('Auth type'), { target: { value: 'apiKey' } })

    const valueInput = screen.getByLabelText('API key value')
    expect(valueInput).toHaveAttribute('type', 'password')

    fireEvent.click(screen.getByRole('button', { name: 'Show api key value' }))
    expect(screen.getByLabelText('API key value')).toHaveAttribute('type', 'text')

    fireEvent.click(screen.getByRole('button', { name: 'Hide api key value' }))
    expect(screen.getByLabelText('API key value')).toHaveAttribute('type', 'password')
  })

  it('starts with empty API key fields when switching from another auth type', () => {
    render(<App />)
    openAuthTab()

    fireEvent.change(screen.getByLabelText('Auth type'), { target: { value: 'bearer' } })
    fireEvent.change(screen.getByLabelText('Token'), { target: { value: 'bearer-token' } })
    fireEvent.change(screen.getByLabelText('Auth type'), { target: { value: 'apiKey' } })

    expect(screen.getByLabelText('API key name')).toHaveValue('')
    expect(screen.getByLabelText('API key value')).toHaveValue('')
    expect(screen.getByLabelText('API key location')).toHaveValue('header')
  })
})
