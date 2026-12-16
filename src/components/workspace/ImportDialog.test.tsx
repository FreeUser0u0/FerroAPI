import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImportPreview } from '@/types'
import { cancelImport, previewImportText } from '@/lib/tauri/import'
import { useUiStore } from '@/stores/uiStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { ImportDialog } from './ImportDialog'

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
}))

vi.mock('@/lib/tauri/import', () => ({
  previewImportText: vi.fn(),
  previewImportFile: vi.fn(),
  applyImport: vi.fn(),
  cancelImport: vi.fn(),
  resolveImportDestination: vi.fn(),
}))

vi.mock('@/stores/tabSession', () => ({
  openRequestPath: vi.fn(),
}))

const previewMock = vi.mocked(previewImportText)
const cancelMock = vi.mocked(cancelImport)

const preview: ImportPreview = {
  importId: 'preview-1',
  format: 'postman',
  sourceName: 'collection.json',
  requestCount: 1,
  folderCount: 1,
  environments: ['Staging'],
  warnings: [],
  nodes: [
    {
      path: 'imports',
      name: 'imports',
      kind: 'folder',
      children: [{ path: 'imports/users.ferro.json', name: 'users', kind: 'request' }],
    },
  ],
}

describe('ImportDialog icons', () => {
  beforeEach(() => {
    previewMock.mockReset()
    cancelMock.mockReset()
    previewMock.mockResolvedValue(preview)
    cancelMock.mockResolvedValue(true)
    useWorkspaceStore.getState().reset()
    useUiStore.getState().reset()
  })

  it('shows format, folder, request and environment icons while keeping labels accessible', async () => {
    render(<ImportDialog onClose={vi.fn()} />)
    const dialog = screen.getByRole('dialog', { name: 'Import' })

    expect(within(dialog).queryByLabelText('Import destination folder')).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('img')).not.toBeInTheDocument()

    fireEvent.change(within(dialog).getByLabelText('Import source text'), {
      target: { value: 'curl https://api.test/users' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Preview text' }))

    const formatBadge = await within(dialog).findByText('Postman collection')
    await waitFor(() => {
      expect(previewMock).toHaveBeenCalledWith('curl https://api.test/users')
    })

    const destinationLabel = within(dialog).getByText('Destination folder')
    expect(destinationLabel.querySelector('svg[data-icon]')).toHaveAttribute(
      'data-icon',
      'folder-open',
    )
    expect(within(dialog).getByLabelText('Import destination folder')).toBeInTheDocument()
    expect(formatBadge.closest('span')?.querySelector('svg[data-icon]')).toHaveAttribute(
      'data-icon',
      'json',
    )
    expect(
      within(dialog).getByText('imports').closest('div')?.querySelector('svg[data-icon]'),
    ).toHaveAttribute('data-icon', 'folder-open')
    expect(
      within(dialog).getByText('users').closest('div')?.querySelector('svg[data-icon]'),
    ).toHaveAttribute('data-icon', 'request')
    expect(
      within(dialog).getByText('Staging').closest('span')?.querySelector('svg[data-icon]'),
    ).toHaveAttribute('data-icon', 'environment')
    expect(within(dialog).queryByRole('img')).not.toBeInTheDocument()
  })
})
