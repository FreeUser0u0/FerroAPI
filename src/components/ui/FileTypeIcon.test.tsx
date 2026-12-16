import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { FileIconId } from '@/lib/fileIcons'
import { FileTypeIcon } from './FileTypeIcon'

const ICON_IDS: FileIconId[] = [
  'folder',
  'folder-open',
  'request',
  'workspace',
  'environment',
  'secret',
  'json',
  'yaml',
  'xml',
  'html',
  'css',
  'javascript',
  'typescript',
  'markdown',
  'text',
  'csv',
  'image',
  'media',
  'archive',
  'binary',
  'graphql',
  'form',
  'multipart',
  'none',
  'file',
]

describe('FileTypeIcon', () => {
  it('is decorative by default', () => {
    const { container } = render(<FileTypeIcon icon="json" />)
    const svg = container.querySelector('svg')

    expect(svg).not.toBeNull()
    expect(svg).toHaveAttribute('aria-hidden', 'true')
    expect(svg).not.toHaveAttribute('role')
    expect(svg).not.toHaveAttribute('aria-label')
    expect(svg).toHaveAttribute('data-icon', 'json')
    expect(svg).toHaveAttribute('width', '16')
    expect(svg).toHaveAttribute('height', '16')
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('renders with a custom size and class', () => {
    const { container } = render(<FileTypeIcon icon="folder" size={14} className="shrink-0" />)
    const svg = container.querySelector('svg')

    expect(svg).toHaveAttribute('width', '14')
    expect(svg).toHaveAttribute('height', '14')
    expect(svg).toHaveClass('shrink-0')
    expect(svg).toHaveAttribute('data-icon', 'folder')
  })

  it('becomes an accessible image when given a title', () => {
    const { container } = render(<FileTypeIcon icon="request" title="Ferro request" />)
    const svg = container.querySelector('svg')

    expect(screen.getByRole('img', { name: 'Ferro request' })).toBe(svg)
    expect(svg).not.toHaveAttribute('aria-hidden')
    expect(svg?.querySelector('title')).toHaveTextContent('Ferro request')
  })

  it('supports an aria-label without a title element', () => {
    const { container } = render(<FileTypeIcon icon="secret" aria-label="Secrets file" />)
    const svg = container.querySelector('svg')

    expect(screen.getByRole('img', { name: 'Secrets file' })).toBe(svg)
    expect(svg).not.toHaveAttribute('aria-hidden')
    expect(svg?.querySelector('title')).toBeNull()
  })

  it('draws distinct artwork for every icon id', () => {
    const markup = new Set<string>()

    for (const icon of ICON_IDS) {
      const { container, unmount } = render(<FileTypeIcon icon={icon} />)
      const svg = container.querySelector('svg')
      expect(svg?.children.length).toBeGreaterThan(0)
      markup.add(svg?.innerHTML ?? '')
      unmount()
    }

    expect(markup.size).toBe(ICON_IDS.length)
  })
})
