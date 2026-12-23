import { fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useSettingsStore } from '@/stores/settingsStore'
import { useThemeStore } from '@/stores/themeStore'
import { useUiStore } from '@/stores/uiStore'
import { SettingsDialog } from './SettingsDialog'

vi.mock('@/lib/tauri/settings', () => ({
  getSettings: vi.fn(async () => ({
    version: 1,
    mockHost: '127.0.0.1',
    mockPort: 8787,
    loadTestRequests: 100,
    loadTestConcurrency: 10,
    loadTestTimeoutMs: 30000,
    theme: 'ferro-dark',
  })),
  saveSettings: vi.fn(async (settings: unknown) => settings),
}))

function Harness() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" aria-label="Open settings" onClick={() => setOpen(true)}>
        Open settings
      </button>
      {open && <SettingsDialog onClose={() => setOpen(false)} />}
    </>
  )
}

describe('SettingsDialog focus management', () => {
  beforeEach(() => {
    useUiStore.getState().reset()
    useSettingsStore.getState().reset()
    useThemeStore.getState().reset()
  })

  it('focuses inside the dialog, traps Tab and restores focus on Escape', () => {
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: 'Open settings' })
    trigger.focus()
    fireEvent.click(trigger)

    const dialog = screen.getByRole('dialog', { name: 'Settings' })
    const close = within(dialog).getByRole('button', { name: 'Close settings' })
    const save = within(dialog).getByRole('button', { name: 'Save settings' })
    expect(close).toHaveFocus()

    save.focus()
    fireEvent.keyDown(save, { key: 'Tab' })
    expect(close).toHaveFocus()

    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
    expect(save).toHaveFocus()

    fireEvent.keyDown(close, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Settings' })).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })
})
