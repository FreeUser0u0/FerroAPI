import type { ImportFormat, RequestBody, TreeNodeKind } from '@/types'

/** Icon ids rendered by `FileTypeIcon`. */
export type FileIconId =
  | 'folder'
  | 'folder-open'
  | 'request'
  | 'workspace'
  | 'environment'
  | 'secret'
  | 'json'
  | 'yaml'
  | 'xml'
  | 'html'
  | 'css'
  | 'javascript'
  | 'typescript'
  | 'markdown'
  | 'text'
  | 'csv'
  | 'image'
  | 'media'
  | 'archive'
  | 'binary'
  | 'graphql'
  | 'form'
  | 'multipart'
  | 'none'
  | 'file'

/** Human-readable names for each icon id, used for titles and accessible labels. */
export const FILE_ICON_LABELS: Record<FileIconId, string> = {
  folder: 'Folder',
  'folder-open': 'Open folder',
  request: 'Ferro request',
  workspace: 'Workspace config',
  environment: 'Environment file',
  secret: 'Secrets file',
  json: 'JSON',
  yaml: 'YAML',
  xml: 'XML',
  html: 'HTML',
  css: 'CSS',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  markdown: 'Markdown',
  text: 'Plain text',
  csv: 'CSV',
  image: 'Image',
  media: 'Audio or video',
  archive: 'Archive',
  binary: 'Binary',
  graphql: 'GraphQL',
  form: 'Form URL encoded',
  multipart: 'Multipart form data',
  none: 'No body',
  file: 'File',
}

export type EntryKind = TreeNodeKind | 'file'

export type BodyFormat = RequestBody['type'] | 'graphql'

export interface WorkspaceEntryLike {
  name: string
  path?: string
  kind?: EntryKind
}

export interface ClassifyEntryOptions {
  /** Only meaningful for folders: true renders the open-folder icon. */
  open?: boolean
}

const EXTENSION_ICONS: Readonly<Record<string, FileIconId>> = {
  // Documents and markup
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  webmanifest: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  xml: 'xml',
  xsd: 'xml',
  xsl: 'xml',
  xslt: 'xml',
  html: 'html',
  htm: 'html',
  xhtml: 'html',
  css: 'css',
  scss: 'css',
  sass: 'css',
  less: 'css',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  txt: 'text',
  text: 'text',
  log: 'text',
  csv: 'csv',
  tsv: 'csv',
  graphql: 'graphql',
  gql: 'graphql',
  // Scripts
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  // Media
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  svg: 'image',
  gif: 'image',
  webp: 'image',
  ico: 'image',
  bmp: 'image',
  avif: 'image',
  tif: 'image',
  tiff: 'image',
  mp3: 'media',
  wav: 'media',
  ogg: 'media',
  flac: 'media',
  m4a: 'media',
  aac: 'media',
  opus: 'media',
  wma: 'media',
  mp4: 'media',
  webm: 'media',
  mov: 'media',
  mkv: 'media',
  avi: 'media',
  m4v: 'media',
  wmv: 'media',
  mpeg: 'media',
  mpg: 'media',
  // Archives
  zip: 'archive',
  gz: 'archive',
  tgz: 'archive',
  tar: 'archive',
  '7z': 'archive',
  rar: 'archive',
  bz2: 'archive',
  xz: 'archive',
  zst: 'archive',
  // Binary and opaque data
  bin: 'binary',
  dat: 'binary',
  exe: 'binary',
  dll: 'binary',
  so: 'binary',
  dylib: 'binary',
  pdf: 'binary',
  wasm: 'binary',
  class: 'binary',
  o: 'binary',
  a: 'binary',
  lib: 'binary',
  dmg: 'binary',
  iso: 'binary',
  msi: 'binary',
  db: 'binary',
  sqlite: 'binary',
  sqlite3: 'binary',
}

function normalize(value: string): string {
  return value.trim().replace(/\\/g, '/').toLowerCase()
}

function baseName(path: string): string {
  const normalized = normalize(path)
  const index = normalized.lastIndexOf('/')
  return index === -1 ? normalized : normalized.slice(index + 1)
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) {
    return ''
  }

  return name.slice(dot + 1)
}

function isEnvironmentPath(path: string, name: string): boolean {
  if (name === '.env' || name.startsWith('.env.') || name.endsWith('.env')) {
    return true
  }

  if (!name.endsWith('.json')) {
    return false
  }

  const segments = normalize(path).split('/')
  return segments.slice(0, -1).includes('environments')
}

function classifyName(path: string, name: string, kind?: EntryKind): FileIconId {
  if (kind === 'request') {
    return 'request'
  }

  if (kind === 'folder') {
    return 'folder'
  }

  if (name === '') {
    return 'file'
  }

  // Ferro requests keep their dedicated icon even though they are JSON files.
  if (name.endsWith('.ferro.json')) {
    return 'request'
  }

  if (name === 'workspace.json') {
    return 'workspace'
  }

  if (name.includes('secret')) {
    return 'secret'
  }

  if (isEnvironmentPath(path, name)) {
    return 'environment'
  }

  const extension = extensionOf(name)
  return EXTENSION_ICONS[extension] ?? 'file'
}

/** Classifies a bare file or folder name (case-insensitive). */
export function classifyFileName(name: string, kind?: EntryKind): FileIconId {
  return classifyName(normalize(name), baseName(name), kind)
}

/** Classifies a workspace-relative or absolute path (case-insensitive). */
export function classifyPath(path: string, kind?: EntryKind): FileIconId {
  const normalized = normalize(path)
  return classifyName(normalized, baseName(normalized), kind)
}

/** Classifies a workspace tree entry, including open/closed folder state. */
export function classifyWorkspaceEntry(
  entry: WorkspaceEntryLike,
  options: ClassifyEntryOptions = {},
): FileIconId {
  if (entry.kind === 'folder') {
    return options.open ? 'folder-open' : 'folder'
  }

  const path = entry.path ?? entry.name
  return classifyPath(path, entry.kind)
}

const TEXT_MIME_ICONS: Readonly<Record<string, FileIconId>> = {
  'text/plain': 'text',
  'text/markdown': 'markdown',
  'text/x-markdown': 'markdown',
  'text/html': 'html',
  'application/xhtml+xml': 'html',
  'text/css': 'css',
  'text/csv': 'csv',
  'application/csv': 'csv',
  'text/javascript': 'javascript',
  'application/javascript': 'javascript',
  'application/x-javascript': 'javascript',
  'text/ecmascript': 'javascript',
  'application/ecmascript': 'javascript',
  'text/typescript': 'typescript',
  'application/typescript': 'typescript',
  'application/graphql': 'graphql',
  'application/x-www-form-urlencoded': 'form',
  'application/yaml': 'yaml',
  'application/x-yaml': 'yaml',
  'text/yaml': 'yaml',
  'text/x-yaml': 'yaml',
  'application/json': 'json',
  'text/json': 'json',
  'application/ndjson': 'json',
  'application/x-ndjson': 'json',
  'application/xml': 'xml',
  'text/xml': 'xml',
}

const ARCHIVE_MIME_TYPES = new Set([
  'application/zip',
  'application/x-zip-compressed',
  'application/gzip',
  'application/x-gzip',
  'application/x-tar',
  'application/x-7z-compressed',
  'application/vnd.rar',
  'application/x-rar-compressed',
  'application/x-bzip2',
  'application/zstd',
  'application/java-archive',
])

/** Maps a MIME or `Content-Type` value to a data-type icon. Parameters like charset are ignored. */
export function classifyMime(contentType: string | null | undefined): FileIconId {
  if (!contentType) {
    return 'file'
  }

  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (mime === '') {
    return 'file'
  }

  const known = TEXT_MIME_ICONS[mime]
  if (known) {
    return known
  }

  if (mime.startsWith('multipart/')) {
    return 'multipart'
  }

  if (mime.endsWith('+json')) {
    return 'json'
  }

  // `image/svg+xml` is treated as an image instead of XML.
  if (mime.startsWith('image/')) {
    return 'image'
  }

  if (mime.startsWith('audio/') || mime.startsWith('video/')) {
    return 'media'
  }

  if (mime.endsWith('+xml')) {
    return 'xml'
  }

  if (ARCHIVE_MIME_TYPES.has(mime)) {
    return 'archive'
  }

  if (mime.startsWith('text/')) {
    return 'text'
  }

  if (mime.includes('/')) {
    return 'binary'
  }

  return 'file'
}

/** Maps a request body type (or `graphql`) to its format icon. */
export function classifyBodyType(type: BodyFormat | null | undefined): FileIconId {
  switch (type) {
    case 'none':
      return 'none'
    case 'json':
      return 'json'
    case 'xml':
      return 'xml'
    case 'text':
      return 'text'
    case 'formUrlEncoded':
      return 'form'
    case 'multipart':
      return 'multipart'
    case 'binary':
      return 'binary'
    case 'graphql':
      return 'graphql'
    default:
      return 'file'
  }
}

/** Maps a detected import format to the icon shown beside its preview. */
export function classifyImportFormat(format: ImportFormat): FileIconId {
  switch (format) {
    case 'postman':
    case 'openapi':
    case 'swagger':
    case 'insomnia':
      return 'json'
    case 'postmanenvironment':
      return 'environment'
    case 'curl':
    case 'bruno':
      return 'text'
  }
}
