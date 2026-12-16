import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import type { LoadedRequest } from '@/types'
import { createEmptyRequest, useTabsStore } from '@/stores/tabsStore'
import { TabStrip } from './TabStrip'

function loadedFile(path: string, name: string): LoadedRequest {
  return {
    path,
    name,
    hash: `hash-${path}`,
    modifiedAt: 1,
    request: createEmptyRequest(),
  }
}

describe('TabStrip icons', () => {
  beforeEach(() => {
    useTabsStore.getState().reset()
  })

  it('shows the request icon for a scratch tab without changing tab semantics', () => {
    render(<TabStrip />)

    const tab = screen.getByRole('tab', { name: 'Untitled' })
    const icon = tab.querySelector('svg[data-icon]')

    expect(icon).toHaveAttribute('data-icon', 'request')
    expect(icon).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByRole('button', { name: 'Close Untitled' })).toBeInTheDocument()
    expect(screen.getByText('1 tab')).toBeInTheDocument()
  })

  it('uses the classifier for workspace file tabs', () => {
    useTabsStore.getState().appendFileTab(loadedFile('requests/users.ferro.json', 'users'))
    useTabsStore
      .getState()
      .appendFileTab(loadedFile('.ferroapi/environments/staging.json', 'staging'))
    render(<TabStrip />)

    const scratchIcon = screen
      .getByRole('tab', { name: 'Untitled' })
      .querySelector('svg[data-icon]')
    const requestIcon = screen.getByRole('tab', { name: 'users' }).querySelector('svg[data-icon]')
    const envIcon = screen.getByRole('tab', { name: 'staging' }).querySelector('svg[data-icon]')

    expect(scratchIcon).toHaveAttribute('data-icon', 'request')
    expect(requestIcon).toHaveAttribute('data-icon', 'request')
    expect(envIcon).toHaveAttribute('data-icon', 'environment')
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })
})
