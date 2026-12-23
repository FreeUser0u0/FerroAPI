import { useState } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RequestHistoryEntry } from '@/types'
import { HISTORY_STORAGE_KEY } from '@/lib/history'
import { useHistoryStore } from '@/stores/historyStore'
import { useRequestStore } from '@/stores/requestStore'
import { openRequestPath } from '@/stores/tabSession'
import { useTabsStore } from '@/stores/tabsStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { HistoryPanel } from './HistoryPanel'

vi.mock('sonner', () => ({
  toast: {
    info: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
}))

vi.mock('@/stores/tabSession', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/tabSession')>()
  return {
    ...actual,
    openRequestPath: vi.fn(),
  }
})

const openPathMock = vi.mocked(openRequestPath)
const ROOT = 'C:\\Dev\\workspace'

function entry(overrides: Partial<RequestHistoryEntry> = {}): RequestHistoryEntry {
  return {
    id: 'entry-1',
    method: 'GET',
    url: 'https://api.test/users?token=secret',
    workspaceRoot: ROOT,
    requestPath: 'requests/users.ferro.json',
    requestName: 'users',
    status: 200,
    statusText: 'OK',
    durationMs: 42,
    errorCode: null,
    timestamp: Date.now(),
    ...overrides,
  }
}

function seed(...entries: RequestHistoryEntry[]): void {
  for (const item of entries) {
    useHistoryStore.getState().record(item)
  }
}

function setWorkspace(root: string | null): void {
  useWorkspaceStore.setState({
    info: root ? { root, name: 'workspace', initialized: false } : null,
  })
}

describe('HistoryPanel', () => {
  beforeEach(() => {
    localStorage.clear()
    openPathMock.mockReset()
    useHistoryStore.getState().reset()
    useTabsStore.getState().reset()
    useRequestStore.getState().reset()
    useUiStore.getState().reset()
    setWorkspace(ROOT)
  })

  it('shows a loading state and then the empty state with a disabled clear action', async () => {
    render(<HistoryPanel onClose={() => {}} />)

    expect(screen.getByRole('status')).toHaveTextContent('Loading request history…')
    expect(await screen.findByText('No history yet. Sent requests will appear here.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Clear history' })).toBeDisabled()
    expect(screen.queryByRole('list', { name: 'Request history entries' })).not.toBeInTheDocument()
  })

  it('renders newest-first safe entries with status, timing and workspace reference', async () => {
    const now = Date.now()
    seed(
      entry({
        id: 'older',
        timestamp: now - 60_000,
        method: 'POST',
        url: 'https://api.test/orders?token=leaked',
        requestPath: 'requests/orders.ferro.json',
        requestName: 'orders',
        status: 201,
        statusText: 'Created',
        durationMs: 1250,
      }),
      entry({
        id: 'newer',
        timestamp: now,
        method: 'DELETE',
        url: 'https://api.test/users/1?key=leaked',
        requestPath: null,
        requestName: null,
        status: null,
        statusText: null,
        durationMs: null,
        errorCode: 'TIMEOUT',
      }),
    )

    render(<HistoryPanel onClose={() => {}} />)

    const rows = await screen.findAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(within(rows[0]!).getByText('DELETE')).toBeVisible()
    expect(within(rows[0]!).getByText('https://api.test/users/1?key=***')).toBeVisible()
    expect(within(rows[0]!).getByText('Scratch request')).toBeVisible()
    expect(within(rows[0]!).getByText('TIMEOUT')).toBeVisible()
    expect(within(rows[0]!).getByText('No timing', { exact: false })).toBeVisible()

    expect(within(rows[1]!).getByText('POST')).toBeVisible()
    expect(within(rows[1]!).getByText('https://api.test/orders?token=***')).toBeVisible()
    expect(within(rows[1]!).getByText('orders · requests/orders.ferro.json')).toBeVisible()
    expect(within(rows[1]!).getByText('201 Created')).toBeVisible()
    expect(within(rows[1]!).getByText(/1\.25 s/)).toBeVisible()

    expect(document.body.innerHTML).not.toContain('leaked')
    expect(document.body.innerHTML).not.toContain('secret')
    expect(screen.getByText('2 entries')).toBeVisible()
  })

  it('opens the saved request tab for matching workspace entries', async () => {
    seed(entry())
    const onClose = vi.fn()
    openPathMock.mockResolvedValue('tab-1')

    render(<HistoryPanel onClose={onClose} />)
    const row = await screen.findByRole('button', { name: /users/ })
    fireEvent.click(row)

    await waitFor(() => expect(openPathMock).toHaveBeenCalledWith('requests/users.ferro.json'))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('stays open when the saved request cannot be opened', async () => {
    seed(entry())
    const onClose = vi.fn()
    openPathMock.mockResolvedValue(null)

    render(<HistoryPanel onClose={onClose} />)
    fireEvent.click(await screen.findByRole('button', { name: /users/ }))

    await waitFor(() => expect(openPathMock).toHaveBeenCalledWith('requests/users.ferro.json'))
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Request history' })).toBeVisible()
  })

  it('restores a safe scratch view for entries from another workspace', async () => {
    seed(
      entry({
        requestPath: 'requests/other.ferro.json',
        workspaceRoot: 'C:\\Dev\\other-workspace',
        url: 'https://api.test/users?token=***',
      }),
    )
    const onClose = vi.fn()

    render(<HistoryPanel onClose={onClose} />)
    fireEvent.click(await screen.findByRole('button', { name: /users/ }))

    expect(openPathMock).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(useRequestStore.getState().draft.method).toBe('GET')
    expect(useRequestStore.getState().draft.url).toBe('https://api.test/users')
    expect(useRequestStore.getState().draft.params).toEqual([
      { key: 'token', value: '***', enabled: true },
    ])
    expect(useTabsStore.getState().tabs.length).toBeGreaterThan(1)
  })

  it('confirms before clearing, names the target and Git impact, and cancels safely', async () => {
    seed(entry({ id: 'a' }), entry({ id: 'b', requestName: 'orders' }))

    render(<HistoryPanel onClose={() => {}} />)
    await screen.findByText('2 entries')

    fireEvent.click(screen.getByRole('button', { name: 'Clear history' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Clear request history?' })
    expect(dialog).toHaveTextContent('removes all 2 entries')
    expect(dialog).toHaveTextContent('Workspace request files in Git are not changed.')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(useHistoryStore.getState().entries).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: 'Clear history' }))
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Clear history' }),
    )

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(await screen.findByText('No history yet. Sent requests will appear here.')).toBeVisible()
    expect(useHistoryStore.getState().entries).toEqual([])
    expect(localStorage.getItem(HISTORY_STORAGE_KEY)).toBe(
      JSON.stringify({ version: 1, entries: [] }),
    )
  })

  it('shows a storage error and retries into the empty state', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
      throw new Error('blocked')
    })

    render(<HistoryPanel onClose={() => {}} />)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'History could not be read from local storage.',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('No history yet. Sent requests will appear here.')).toBeVisible()
  })

  it('shows a persistence warning without discarding the session entries', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded')
    })
    seed(entry())

    render(<HistoryPanel onClose={() => {}} />)
    expect(
      await screen.findByText('History could not be saved to local storage for this session.'),
    ).toBeVisible()
    expect(await screen.findByRole('button', { name: /users/ })).toBeVisible()
  })

  it('traps focus, closes with Escape and restores focus to the trigger', async () => {
    seed(entry())
    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open history
          </button>
          {open && <HistoryPanel onClose={() => setOpen(false)} />}
        </>
      )
    }

    render(<Harness />)
    const trigger = screen.getByRole('button', { name: 'Open history' })
    trigger.focus()
    fireEvent.click(trigger)

    const closeButton = await screen.findByRole('button', { name: 'Close history' })
    await waitFor(() => expect(closeButton).toHaveFocus())
    expect(useUiStore.getState().blockingModalCount).toBe(1)

    const clearButton = await screen.findByRole('button', { name: 'Clear history' })
    await waitFor(() => expect(clearButton).toBeEnabled())
    const entryButton = await screen.findByRole('button', { name: /users/ })

    // Shift+Tab from the first focusable wraps to the last; Tab from the last wraps to the first.
    clearButton.focus()
    fireEvent.keyDown(clearButton, { key: 'Tab', shiftKey: true })
    expect(entryButton).toHaveFocus()

    fireEvent.keyDown(entryButton, { key: 'Tab' })
    expect(clearButton).toHaveFocus()

    fireEvent.keyDown(closeButton, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(trigger).toHaveFocus()
    expect(useUiStore.getState().blockingModalCount).toBe(0)
  })
})
