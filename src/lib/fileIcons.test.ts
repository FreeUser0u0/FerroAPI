import { describe, expect, it } from 'vitest'
import {
  classifyBodyType,
  classifyFileName,
  classifyImportFormat,
  classifyMime,
  classifyPath,
  classifyWorkspaceEntry,
  FILE_ICON_LABELS,
  type FileIconId,
} from './fileIcons'

const ALL_ICON_IDS: FileIconId[] = [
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

describe('classifyFileName', () => {
  it('maps Ferro request files before generic JSON', () => {
    expect(classifyFileName('users.ferro.json')).toBe('request')
    expect(classifyFileName('Users.FERRO.JSON')).toBe('request')
    expect(classifyFileName('get-user.ferro.json')).toBe('request')
    expect(classifyFileName('users.json')).toBe('json')
    expect(classifyFileName('users', 'request')).toBe('request')
  })

  it('maps workspace, environment and secret files case-insensitively', () => {
    expect(classifyFileName('workspace.json')).toBe('workspace')
    expect(classifyFileName('Workspace.JSON')).toBe('workspace')
    expect(classifyFileName('.env')).toBe('environment')
    expect(classifyFileName('.env.example')).toBe('environment')
    expect(classifyFileName('.ENV.Local')).toBe('environment')
    expect(classifyFileName('prod.env')).toBe('environment')
    expect(classifyFileName('.secrets.json')).toBe('secret')
    expect(classifyFileName('dev.secrets.json')).toBe('secret')
    expect(classifyFileName('Client-SECRET.txt')).toBe('secret')
    expect(classifyFileName('.env.secret')).toBe('secret')
  })

  it('maps common file formats by extension', () => {
    expect(classifyFileName('config.yaml')).toBe('yaml')
    expect(classifyFileName('config.yml')).toBe('yaml')
    expect(classifyFileName('feed.xml')).toBe('xml')
    expect(classifyFileName('index.html')).toBe('html')
    expect(classifyFileName('index.htm')).toBe('html')
    expect(classifyFileName('styles.css')).toBe('css')
    expect(classifyFileName('app.js')).toBe('javascript')
    expect(classifyFileName('app.jsx')).toBe('javascript')
    expect(classifyFileName('app.mjs')).toBe('javascript')
    expect(classifyFileName('app.ts')).toBe('typescript')
    expect(classifyFileName('app.tsx')).toBe('typescript')
    expect(classifyFileName('README.md')).toBe('markdown')
    expect(classifyFileName('notes.txt')).toBe('text')
    expect(classifyFileName('server.log')).toBe('text')
    expect(classifyFileName('rows.csv')).toBe('csv')
    expect(classifyFileName('schema.graphql')).toBe('graphql')
  })

  it('maps images, media, archives and binary files', () => {
    for (const name of [
      'logo.png',
      'photo.jpg',
      'photo.jpeg',
      'vector.svg',
      'anim.gif',
      'x.webp',
      'favicon.ico',
    ]) {
      expect(classifyFileName(name)).toBe('image')
    }

    for (const name of ['clip.mp3', 'voice.wav', 'movie.mp4', 'stream.webm']) {
      expect(classifyFileName(name)).toBe('media')
    }

    for (const name of [
      'bundle.zip',
      'backup.tar.gz',
      'archive.tar',
      'archive.7z',
      'archive.rar',
    ]) {
      expect(classifyFileName(name)).toBe('archive')
    }

    for (const name of ['payload.bin', 'data.dat', 'tool.exe', 'spec.pdf', 'module.wasm']) {
      expect(classifyFileName(name)).toBe('binary')
    }
  })

  it('falls back to the generic file icon', () => {
    expect(classifyFileName('notes.unknown')).toBe('file')
    expect(classifyFileName('Makefile')).toBe('file')
    expect(classifyFileName('.gitignore')).toBe('file')
    expect(classifyFileName('')).toBe('file')
    expect(classifyFileName('folder', 'folder')).toBe('folder')
  })
})

describe('classifyPath', () => {
  it('handles POSIX and Windows separators', () => {
    expect(classifyPath('requests/users.ferro.json')).toBe('request')
    expect(classifyPath('requests\\users.ferro.json')).toBe('request')
    expect(classifyPath('C:\\repo\\.ferroapi\\workspace.json')).toBe('workspace')
    expect(classifyPath('C:\\repo\\.ferroapi\\environments\\staging.json')).toBe('environment')
    expect(classifyPath('.ferroapi\\environments\\staging.SECRETS.json')).toBe('secret')
    expect(classifyPath('C:\\repo\\assets\\logo.png')).toBe('image')
  })

  it('identifies environments directory contents as environments', () => {
    expect(classifyPath('.ferroapi/environments/prod.json')).toBe('environment')
    expect(classifyPath('environments/local.json')).toBe('environment')
    expect(classifyPath('config/prod.json')).toBe('json')
    expect(classifyFileName('prod.json')).toBe('json')
    expect(classifyPath('.ferroapi/environments/readme.md')).toBe('markdown')
    expect(classifyPath('.ferroapi/environments')).toBe('file')
  })
})

describe('classifyWorkspaceEntry', () => {
  it('handles folders open and closed', () => {
    const folder = { name: 'requests', path: 'requests', kind: 'folder' as const }
    expect(classifyWorkspaceEntry(folder)).toBe('folder')
    expect(classifyWorkspaceEntry(folder, { open: true })).toBe('folder-open')
    expect(classifyWorkspaceEntry(folder, { open: false })).toBe('folder')
  })

  it('uses the path for file-like entries', () => {
    expect(
      classifyWorkspaceEntry({
        name: 'users',
        path: 'requests/users.ferro.json',
        kind: 'request',
      }),
    ).toBe('request')
    expect(classifyWorkspaceEntry({ name: '.env.example', kind: 'file' })).toBe('environment')
    expect(classifyWorkspaceEntry({ name: 'logo.png' })).toBe('image')
    expect(classifyWorkspaceEntry({ name: 'notes', path: 'notes.txt' })).toBe('text')
  })
})

describe('classifyMime', () => {
  it('handles JSON and suffix MIME types with parameters', () => {
    expect(classifyMime('application/json')).toBe('json')
    expect(classifyMime('Application/JSON; charset=utf-8')).toBe('json')
    expect(classifyMime('application/problem+json; charset=utf-8')).toBe('json')
    expect(classifyMime('application/vnd.api+json')).toBe('json')
  })

  it('handles text, markup and script MIME types', () => {
    expect(classifyMime('text/plain; charset=utf-8')).toBe('text')
    expect(classifyMime('text/event-stream')).toBe('text')
    expect(classifyMime('text/html; charset=UTF-8')).toBe('html')
    expect(classifyMime('application/xhtml+xml')).toBe('html')
    expect(classifyMime('application/xml')).toBe('xml')
    expect(classifyMime('text/xml; charset=utf-8')).toBe('xml')
    expect(classifyMime('application/soap+xml')).toBe('xml')
    expect(classifyMime('text/markdown')).toBe('markdown')
    expect(classifyMime('text/csv')).toBe('csv')
    expect(classifyMime('text/css')).toBe('css')
    expect(classifyMime('text/javascript')).toBe('javascript')
    expect(classifyMime('application/typescript')).toBe('typescript')
    expect(classifyMime('application/yaml')).toBe('yaml')
    expect(classifyMime('application/graphql')).toBe('graphql')
  })

  it('handles request body MIME types', () => {
    expect(classifyMime('application/x-www-form-urlencoded; charset=utf-8')).toBe('form')
    expect(classifyMime('multipart/form-data; boundary=----abc')).toBe('multipart')
    expect(classifyMime('multipart/mixed')).toBe('multipart')
  })

  it('handles media, image, archive and binary MIME types', () => {
    expect(classifyMime('image/png')).toBe('image')
    expect(classifyMime('image/svg+xml')).toBe('image')
    expect(classifyMime('audio/mpeg')).toBe('media')
    expect(classifyMime('video/mp4')).toBe('media')
    expect(classifyMime('application/zip')).toBe('archive')
    expect(classifyMime('application/gzip')).toBe('archive')
    expect(classifyMime('application/octet-stream')).toBe('binary')
    expect(classifyMime('application/pdf')).toBe('binary')
    expect(classifyMime('application/wasm')).toBe('binary')
    expect(classifyMime('application/vnd.company.blob')).toBe('binary')
  })

  it('returns the generic file icon for missing or malformed values', () => {
    expect(classifyMime(null)).toBe('file')
    expect(classifyMime(undefined)).toBe('file')
    expect(classifyMime('')).toBe('file')
    expect(classifyMime('; charset=utf-8')).toBe('file')
    expect(classifyMime('not-a-mime')).toBe('file')
  })
})

describe('classifyBodyType', () => {
  it('maps request body formats to icons', () => {
    expect(classifyBodyType('none')).toBe('none')
    expect(classifyBodyType('json')).toBe('json')
    expect(classifyBodyType('xml')).toBe('xml')
    expect(classifyBodyType('text')).toBe('text')
    expect(classifyBodyType('formUrlEncoded')).toBe('form')
    expect(classifyBodyType('multipart')).toBe('multipart')
    expect(classifyBodyType('binary')).toBe('binary')
    expect(classifyBodyType('graphql')).toBe('graphql')
  })

  it('returns the generic file icon for missing values', () => {
    expect(classifyBodyType(null)).toBe('file')
    expect(classifyBodyType(undefined)).toBe('file')
  })
})

describe('classifyImportFormat', () => {
  it('maps import formats to source icons', () => {
    expect(classifyImportFormat('postman')).toBe('json')
    expect(classifyImportFormat('postmanenvironment')).toBe('environment')
    expect(classifyImportFormat('openapi')).toBe('json')
    expect(classifyImportFormat('swagger')).toBe('json')
    expect(classifyImportFormat('curl')).toBe('text')
    expect(classifyImportFormat('insomnia')).toBe('json')
    expect(classifyImportFormat('bruno')).toBe('text')
  })
})

describe('FILE_ICON_LABELS', () => {
  it('provides a non-empty label for every icon id', () => {
    for (const id of ALL_ICON_IDS) {
      expect(FILE_ICON_LABELS[id].length).toBeGreaterThan(0)
    }
  })
})
