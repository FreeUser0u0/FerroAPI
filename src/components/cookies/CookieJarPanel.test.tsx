import { useState } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CookieEntry, CookieList } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { clearCookies, deleteCookie, listCookies } from '@/lib/tauri/cookies'
import { useUiStore } from '@/stores/uiStore'
import { CookieJarPanel } from './CookieJarPanel'

vi.mock('@/lib/tauri/cookies', () => ({
  listCookies: vi.fn(),
  deleteCookie: vi.fn(),
  clearCookies: vi.fn(),
}))

const listMock = vi.mocked(listCookies)
const deleteMock = vi.mocked(deleteCookie)
const clearMock = vi.mocked(clearCookies)

function cookie(overrides: Partial<CookieEntry> = {}): CookieEntry {
  return {
    name: 'session',
    domain: 'api.test',
    path: '/',
    secure: true,
    httpOnly: true,
    session: false,
    expiresAt: new Date(2026, 5, 12, 15, 30, 0).getTime(),
    value: '********',
    ...overrides,
  }
}

function list(cookies: CookieEntry[], total = cookies.length): CookieList {
  return { cookies, total }
}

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

describe('CookieJarPanel', () => {
  beforeEach(() => {
    listMock.mockReset()
    deleteMock.mockReset()
    clearMock.mockReset()
    useUiStore.getState().reset()
  })

  it('shows a loading state and then an explanatory empty state', async () => {
    const initial = deferred<CookieList>()
    listMock.mockReturnValueOnce(initial.promise)

    render(<CookieJarPanel onClose={() => {}} />)

    expect(screen.getByRole('dialog', { name: 'Cookie jar' })).toBeVisible()
    expect(screen.getByRole('status')).toHaveTextContent('Loading cookies…')
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled()

    initial.resolve(list([]))

    expect(await screen.findByText('No cookies captured yet.')).toBeVisible()
    expect(
      screen.getByText(/Send a request whose response includes Set-Cookie headers/),
    ).toBeVisible()
    expect(screen.getByRole('button', { name: 'Clear jar' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled()
  })

  it('lists captured cookies with metadata, flags, expiry and masked values only', async () => {
    listMock.mockResolvedValue(
      list([
        cookie({ name: 'session', value: '********' }),
        cookie({
          name: 'theme',
          domain: 'cdn.test',
          path: '/app',
          secure: false,
          httpOnly: false,
          session: true,
          expiresAt: null,
          value: '********',
        }),
      ]),
    )

    render(<CookieJarPanel onClose={() => {}} />)
    const table = await screen.findByRole('table', {
      name: /Captured cookies\. Values are masked and never shown\./,
    })

    const rows = within(table).getAllByRole('row')
    expect(rows).toHaveLength(3)
    expect(within(rows[1]!).getByText('session')).toBeVisible()
    expect(within(rows[1]!).getByText('api.test')).toBeVisible()
    expect(within(rows[1]!).getByText('/')).toBeVisible()
    expect(within(rows[1]!).getByText('Secure')).toBeVisible()
    expect(within(rows[1]!).getByText('HttpOnly')).toBeVisible()
    expect(within(rows[1]!).getByText('********')).toBeVisible()

    expect(within(rows[2]!).getByText('theme')).toBeVisible()
    expect(within(rows[2]!).getByText('cdn.test')).toBeVisible()
    expect(within(rows[2]!).getByText('/app')).toBeVisible()
    expect(within(rows[2]!).getByText('Session')).toBeVisible()
    expect(within(rows[2]!).getByText('—')).toBeVisible()

    expect(screen.getByRole('button', { name: 'Clear jar' })).toBeEnabled()
    expect(
      screen.getByRole('button', { name: 'Delete cookie session for api.test/' }),
    ).toBeVisible()
  })

  it('never displays a raw value even when IPC data is malformed', async () => {
    listMock.mockResolvedValue(
      list([cookie({ name: 'session', value: 'raw-cookie-value-must-not-leak' })]),
    )

    render(<CookieJarPanel onClose={() => {}} />)
    await screen.findByText('session')

    expect(document.body.innerHTML).not.toContain('raw-cookie-value-must-not-leak')
    for (const element of Array.from(document.body.querySelectorAll('*'))) {
      for (const attribute of Array.from(element.attributes)) {
        expect(attribute.value).not.toContain('raw-cookie-value-must-not-leak')
      }
    }
    expect(screen.getAllByText('********').length).toBeGreaterThan(0)
  })

  it('refreshes the list on demand and keeps showing a loading state', async () => {
    const refresh = deferred<CookieList>()
    listMock.mockResolvedValueOnce(list([cookie()])).mockReturnValueOnce(refresh.promise)

    render(<CookieJarPanel onClose={() => {}} />)
    await screen.findByText('session')

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(listMock).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled()
    expect(screen.getByText('session')).toBeVisible()

    // Resolve the second refresh with the same content.
    refresh.resolve(list([cookie()]))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled())
  })

  it('confirms before deleting one cookie and refreshes afterwards', async () => {
    listMock.mockResolvedValueOnce(list([cookie()])).mockResolvedValueOnce(list([]))
    deleteMock.mockResolvedValue(true)

    render(<CookieJarPanel onClose={() => {}} />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Delete cookie session for api.test/' }),
    )

    const dialog = screen.getByRole('alertdialog', { name: 'Delete cookie?' })
    expect(dialog).toHaveTextContent(
      'Remove "session" for api.test/ from the in-memory cookie jar?',
    )
    expect(dialog).toHaveTextContent('Workspace and Git-tracked files are not changed.')
    expect(deleteMock).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(deleteMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Delete cookie session for api.test/' }))
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete cookie' }),
    )

    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('api.test', 'session', '/'))
    expect(await screen.findByText('Deleted cookie "session" for api.test.')).toBeVisible()
    expect(await screen.findByText('No cookies captured yet.')).toBeVisible()
  })

  it('confirms before clearing the jar, names the target and Git impact', async () => {
    listMock
      .mockResolvedValueOnce(list([cookie(), cookie({ name: 'theme' })]))
      .mockResolvedValueOnce(list([]))
    clearMock.mockResolvedValue(2)

    render(<CookieJarPanel onClose={() => {}} />)
    expect(await screen.findByText('2 cookies')).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Clear jar' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Clear cookie jar?' })
    expect(dialog).toHaveTextContent(
      'Remove all 2 cookies from the in-memory jar? Later requests will no longer send them.',
    )
    expect(dialog).toHaveTextContent('Workspace and Git-tracked files are not changed.')
    expect(clearMock).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear jar' }))

    await waitFor(() => expect(clearMock).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('Cleared 2 cookies.')).toBeVisible()
    expect(await screen.findByText('No cookies captured yet.')).toBeVisible()
  })

  it('shows backend errors with a retry action', async () => {
    listMock
      .mockRejectedValueOnce(new IpcError({ code: 'INTERNAL', message: 'Jar unavailable' }))
      .mockResolvedValueOnce(list([cookie()]))

    render(<CookieJarPanel onClose={() => {}} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('INTERNAL: Jar unavailable')

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('session')).toBeVisible()
    expect(screen.queryByText('INTERNAL: Jar unavailable')).not.toBeInTheDocument()
  })

  it('keeps the jar open on delete failure and surfaces the error', async () => {
    listMock.mockResolvedValue(list([cookie()]))
    deleteMock.mockRejectedValue(new Error('delete failed'))

    render(<CookieJarPanel onClose={() => {}} />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Delete cookie session for api.test/' }),
    )
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete cookie' }),
    )

    expect(await screen.findByRole('alert')).toHaveTextContent('delete failed')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.getByText('session')).toBeVisible()
  })

  it('traps focus, closes with Escape, restores focus and manages the modal guard', async () => {
    listMock.mockResolvedValue(list([cookie()]))
    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open cookies
          </button>
          {open && <CookieJarPanel onClose={() => setOpen(false)} />}
        </>
      )
    }

    render(<Harness />)
    const trigger = screen.getByRole('button', { name: 'Open cookies' })
    trigger.focus()
    fireEvent.click(trigger)

    const closeButton = await screen.findByRole('button', { name: 'Close cookie jar' })
    await waitFor(() => expect(closeButton).toHaveFocus())
    expect(useUiStore.getState().blockingModalCount).toBe(1)

    fireEvent.keyDown(closeButton, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(trigger).toHaveFocus()
    expect(useUiStore.getState().blockingModalCount).toBe(0)
  })

  it('does not close the dialog with Escape while a confirmation is open', async () => {
    listMock.mockResolvedValue(list([cookie()]))
    const onClose = vi.fn()

    render(<CookieJarPanel onClose={onClose} />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Delete cookie session for api.test/' }),
    )
    const dialog = screen.getByRole('alertdialog', { name: 'Delete cookie?' })
    fireEvent.keyDown(dialog, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Cookie jar' })).toBeVisible()
  })
})
