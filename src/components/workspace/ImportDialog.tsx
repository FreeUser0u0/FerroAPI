import { useEffect, useId, useRef, useState } from 'react'
import { open } from '@tauri-apps/plugin-dialog'
import {
  AlertTriangle,
  ArrowRight,
  Download,
  FolderSearch,
  LoaderCircle,
  Upload,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import type { ImportConflictPolicy, ImportFormat, ImportPreview, TreeNode } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import {
  classifyFileName,
  classifyImportFormat,
  classifyWorkspaceEntry,
  type FileIconId,
} from '@/lib/fileIcons'
import { FileTypeIcon } from '@/components/ui/FileTypeIcon'
import {
  applyImport,
  cancelImport,
  previewImportFile,
  previewImportText,
  resolveImportDestination,
} from '@/lib/tauri/import'
import { folderForSelection, sortTreeNodes } from '@/lib/workspaceTree'
import { openRequestPath } from '@/stores/tabSession'
import { refreshWorkspaceTreeSilently, useWorkspaceStore } from '@/stores/workspaceStore'
import { useModalGuard } from '@/hooks/useModalGuard'
import { Modal } from '@/components/ui/Modal'
import { inputClassName, labelClassName } from '@/components/ui/formStyles'

interface ImportDialogProps {
  onClose: () => void
}

const FORMAT_LABELS: Record<ImportFormat, string> = {
  postman: 'Postman collection',
  postmanenvironment: 'Postman environment',
  openapi: 'OpenAPI',
  swagger: 'Swagger',
  curl: 'cURL command',
  insomnia: 'Insomnia export',
  bruno: 'Bruno collection',
}

const POLICY_OPTIONS: ReadonlyArray<{
  id: ImportConflictPolicy
  label: string
  hint: string
}> = [
  { id: 'skip', label: 'Skip existing', hint: 'Keep files already at the destination' },
  { id: 'overwrite', label: 'Overwrite existing', hint: 'Replace files with the same name' },
  { id: 'rename', label: 'Keep both', hint: 'Give new files a numbered name' },
]

const NO_NODES: readonly TreeNode[] = []

function describeError(error: unknown, fallback: string): string {
  if (error instanceof IpcError) {
    return error.detail
      ? `${error.code}: ${error.message} (${error.detail})`
      : `${error.code}: ${error.message}`
  }

  return error instanceof Error ? error.message : fallback
}

function collectFolderPaths(nodes: readonly TreeNode[]): string[] {
  const paths: string[] = []

  function visit(list: readonly TreeNode[]): void {
    for (const node of sortTreeNodes(list)) {
      if (node.kind !== 'folder') {
        continue
      }
      paths.push(node.path)
      visit(node.children ?? [])
    }
  }

  visit(nodes)
  return paths
}

function previewSourceIcon(preview: ImportPreview): FileIconId {
  const fromName = classifyFileName(preview.sourceName)
  return fromName === 'file' ? classifyImportFormat(preview.format) : fromName
}

function PreviewTree({ nodes, depth = 0 }: { nodes: readonly TreeNode[]; depth?: number }) {
  if (nodes.length === 0) {
    return null
  }

  return (
    <ul className="flex flex-col gap-0.5">
      {sortTreeNodes(nodes).map((node) => (
        <li key={node.path}>
          <div
            className="flex items-center gap-1.5 py-0.5 text-[11px] text-text-primary"
            style={{ paddingLeft: `${depth * 14}px` }}
            title={node.path}
          >
            <FileTypeIcon
              icon={classifyWorkspaceEntry(node, {
                open: node.kind === 'folder' && (node.children?.length ?? 0) > 0,
              })}
              size={14}
              className="shrink-0"
            />
            <span className="truncate">{node.name}</span>
          </div>
          {node.children && node.children.length > 0 && (
            <PreviewTree nodes={node.children} depth={depth + 1} />
          )}
        </li>
      ))}
    </ul>
  )
}

export function ImportDialog({ onClose }: ImportDialogProps) {
  const titleId = useId()
  useModalGuard(true)

  const nodes = useWorkspaceStore((state) => state.tree?.nodes ?? NO_NODES)

  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [sourceError, setSourceError] = useState<string | null>(null)
  const [loadingFile, setLoadingFile] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [loadingText, setLoadingText] = useState(false)
  const [destination, setDestination] = useState(() => {
    const state = useWorkspaceStore.getState()
    return folderForSelection(state.tree?.nodes ?? [], state.selectedPath)
  })
  const [browsing, setBrowsing] = useState(false)
  const [policy, setPolicy] = useState<ImportConflictPolicy>('skip')
  const [includeEnvironments, setIncludeEnvironments] = useState(true)
  const [applying, setApplying] = useState(false)
  const [applyError, setApplyError] = useState<string | null>(null)
  const pendingImportId = useRef<string | null>(null)

  const loadingSource = loadingFile || loadingText
  const busy = applying || loadingSource || browsing

  useEffect(
    () => () => {
      const id = pendingImportId.current
      if (id) {
        void cancelImport(id).catch(() => {
          // The backend cache expires the preview on its own.
        })
      }
    },
    [],
  )

  function replacePreview(next: ImportPreview | null): void {
    const previous = pendingImportId.current
    if (previous && previous !== next?.importId) {
      void cancelImport(previous).catch(() => {
        // The backend cache expires the preview on its own.
      })
    }
    pendingImportId.current = next?.importId ?? null
    setPreview(next)
    setApplyError(null)
  }

  function requestClose(): void {
    if (busy) {
      return
    }

    if (pendingImportId.current) {
      void cancelImport(pendingImportId.current).catch(() => {
        // The backend cache expires the preview on its own.
      })
      pendingImportId.current = null
    }
    setPreview(null)
    onClose()
  }

  async function handlePickFile(): Promise<void> {
    await pickSource(false)
  }

  async function handlePickFolder(): Promise<void> {
    await pickSource(true)
  }

  async function pickSource(directory: boolean): Promise<void> {
    if (busy) {
      return
    }

    setLoadingFile(true)
    setSourceError(null)
    try {
      const selected = await open(
        directory
          ? { multiple: false, directory: true, title: 'Choose a Bruno collection folder' }
          : {
              multiple: false,
              directory: false,
              title: 'Choose an import file',
              filters: [
                { name: 'Import sources', extensions: ['json', 'yaml', 'yml', 'txt', 'bru'] },
              ],
            },
      )
      if (typeof selected !== 'string') {
        return
      }

      const next = await previewImportFile(selected)
      replacePreview(next)
    } catch (error) {
      setSourceError(describeError(error, 'Could not preview the import'))
    } finally {
      setLoadingFile(false)
    }
  }

  async function handlePreviewText(): Promise<void> {
    if (busy) {
      return
    }

    const text = pasteText.trim()
    if (text === '') {
      setSourceError(
        'Paste a cURL command, an OpenAPI/Postman/Insomnia document or a Bruno request first.',
      )
      return
    }

    setLoadingText(true)
    setSourceError(null)
    try {
      const next = await previewImportText(text)
      replacePreview(next)
    } catch (error) {
      setSourceError(describeError(error, 'Could not preview the pasted text'))
    } finally {
      setLoadingText(false)
    }
  }

  async function handleBrowseDestination(): Promise<void> {
    if (busy) {
      return
    }

    setBrowsing(true)
    setApplyError(null)
    try {
      const root = useWorkspaceStore.getState().info?.root
      const selected = await open({
        directory: true,
        multiple: false,
        title: 'Choose the import destination',
        ...(root ? { defaultPath: root } : {}),
      })
      if (typeof selected !== 'string') {
        return
      }

      const resolved = await resolveImportDestination(selected)
      setDestination(resolved.path)
    } catch (error) {
      setApplyError(describeError(error, 'Could not choose the destination folder'))
    } finally {
      setBrowsing(false)
    }
  }

  async function handleApply(): Promise<void> {
    if (!preview || applying || busy) {
      return
    }

    setApplying(true)
    setApplyError(null)
    try {
      const result = await applyImport({
        importId: preview.importId,
        destination,
        policy,
        includeEnvironments: preview.environments.length > 0 && includeEnvironments,
      })
      pendingImportId.current = null

      const summary: string[] = []
      if (result.created > 0) {
        summary.push(`${result.created} created`)
      }
      if (result.overwritten > 0) {
        summary.push(`${result.overwritten} overwritten`)
      }
      if (result.skipped > 0) {
        summary.push(`${result.skipped} skipped`)
      }
      if (result.environments.length > 0) {
        summary.push(
          `${result.environments.length} environment${result.environments.length === 1 ? '' : 's'} imported`,
        )
      }

      if (summary.length > 0) {
        toast.success(`Import finished: ${summary.join(', ')}`)
      } else {
        toast.success('Import finished')
      }

      if (result.errors.length > 0) {
        const first = result.errors[0]
        toast.error(
          `${result.errors.length} item${result.errors.length === 1 ? '' : 's'} could not be imported`,
          first ? { description: `${first.path}: ${first.message}` } : undefined,
        )
      }

      await refreshWorkspaceTreeSilently()
      if (result.firstRequest) {
        await openRequestPath(result.firstRequest)
      }
      onClose()
    } catch (error) {
      setApplyError(describeError(error, 'Could not apply the import'))
    } finally {
      setApplying(false)
    }
  }

  const folderPaths = collectFolderPaths(nodes)
  const destinationOptions =
    destination === '' || folderPaths.includes(destination)
      ? folderPaths
      : [destination, ...folderPaths]

  const canApply =
    preview !== null &&
    !applying &&
    (preview.requestCount > 0 || (includeEnvironments && preview.environments.length > 0))

  return (
    <Modal open labelledBy={titleId} size="lg" onClose={requestClose}>
      <div className="flex max-h-[min(86vh,52rem)] flex-col">
        <header className="flex items-center gap-3 border-b border-border-subtle px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2
              id={titleId}
              className="flex items-center gap-1.5 text-sm font-semibold text-text-primary"
            >
              <Download className="size-4 text-accent" aria-hidden="true" />
              Import
            </h2>
            <p className="mt-0.5 text-[11px] text-text-muted">
              Postman, Insomnia and Bruno collections, OpenAPI/Swagger documents and cURL commands.
            </p>
          </div>

          <button
            type="button"
            aria-label="Close import"
            title="Close import"
            disabled={busy}
            onClick={requestClose}
            className="grid size-7 shrink-0 place-items-center rounded text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-auto px-4 py-4">
          {!preview && (
            <div className="flex flex-col gap-4">
              <section className="rounded-md border border-border-subtle bg-surface-0/50 p-4">
                <h3 className={labelClassName}>From a file</h3>
                <p className="mt-1 text-[11px] leading-relaxed text-text-muted">
                  Choose a Postman or Insomnia export, an OpenAPI/Swagger document, or a single
                  Bruno <span className="font-mono">.bru</span> request. To import a whole Bruno
                  collection, choose its folder.
                </p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handlePickFile()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border-subtle bg-surface-2 px-3 text-xs font-medium text-text-primary transition-colors hover:bg-surface-2/70 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {loadingFile ? (
                      <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Upload className="size-3.5" aria-hidden="true" />
                    )}
                    {loadingFile ? 'Reading…' : 'Choose file…'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handlePickFolder()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border-subtle bg-surface-2 px-3 text-xs font-medium text-text-primary transition-colors hover:bg-surface-2/70 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <FolderSearch className="size-3.5" aria-hidden="true" />
                    Choose folder…
                  </button>
                </div>
              </section>

              <div className="flex items-center gap-3 text-[10px] uppercase tracking-[0.14em] text-text-muted">
                <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
                or
                <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
              </div>

              <section className="rounded-md border border-border-subtle bg-surface-0/50 p-4">
                <label htmlFor={`${titleId}-paste`} className={labelClassName}>
                  Paste text
                </label>
                <p className="mt-1 text-[11px] leading-relaxed text-text-muted">
                  Paste a cURL command, a Postman or Insomnia export, an OpenAPI document, or a
                  Bruno request. The format is detected automatically.
                </p>
                <textarea
                  id={`${titleId}-paste`}
                  aria-label="Import source text"
                  value={pasteText}
                  disabled={busy}
                  onChange={(event) => setPasteText(event.target.value)}
                  rows={8}
                  spellCheck={false}
                  placeholder={'curl https://api.example.com/users -H "Accept: application/json"'}
                  className="mt-2 w-full resize-y rounded-md border border-border-subtle bg-surface-0 px-2.5 py-2 font-mono text-xs text-text-primary placeholder:text-text-muted/60 focus:border-accent focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                />
                <button
                  type="button"
                  disabled={busy || pasteText.trim() === ''}
                  onClick={() => void handlePreviewText()}
                  className="mt-2 inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-semibold text-surface-0 transition-colors hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {loadingText ? (
                    <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  )}
                  {loadingText ? 'Reading…' : 'Preview text'}
                </button>
              </section>

              {sourceError && (
                <p
                  role="alert"
                  className="rounded border border-status-danger/30 bg-status-danger/10 px-3 py-2 text-[11px] leading-relaxed text-status-danger"
                >
                  {sourceError}
                </p>
              )}
            </div>
          )}

          {preview && (
            <div className="flex flex-col gap-4">
              <section className="rounded-md border border-border-subtle bg-surface-0/50 p-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 rounded border border-accent/30 bg-accent/10 px-2 py-0.5 text-[10px] font-medium text-accent">
                    <FileTypeIcon
                      icon={previewSourceIcon(preview)}
                      size={14}
                      className="shrink-0"
                    />
                    {FORMAT_LABELS[preview.format]}
                  </span>
                  <span className="min-w-0 max-w-full truncate font-mono text-[11px] text-text-primary">
                    {preview.sourceName}
                  </span>
                  <button
                    type="button"
                    disabled={applying}
                    onClick={() => {
                      setSourceError(null)
                      replacePreview(null)
                    }}
                    className="ml-auto rounded px-2 py-0.5 text-[11px] font-medium text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary disabled:opacity-50"
                  >
                    Choose another source
                  </button>
                </div>

                <div className="mt-2 flex flex-wrap gap-2 text-[11px] text-text-muted">
                  <span>
                    <span className="font-mono text-text-primary">{preview.requestCount}</span>{' '}
                    request{preview.requestCount === 1 ? '' : 's'}
                  </span>
                  <span>
                    <span className="font-mono text-text-primary">{preview.folderCount}</span>{' '}
                    folder{preview.folderCount === 1 ? '' : 's'}
                  </span>
                  {preview.environments.length > 0 && (
                    <span>
                      <span className="font-mono text-text-primary">
                        {preview.environments.length}
                      </span>{' '}
                      environment{preview.environments.length === 1 ? '' : 's'}
                    </span>
                  )}
                </div>

                {preview.nodes.length > 0 && (
                  <div className="mt-3 max-h-40 overflow-auto rounded border border-border-subtle bg-surface-0 px-2 py-1.5">
                    <PreviewTree nodes={preview.nodes} />
                  </div>
                )}
              </section>

              {preview.warnings.length > 0 && (
                <section
                  role="alert"
                  className="rounded-md border border-status-warning/30 bg-status-warning/10 p-3"
                >
                  <p className="flex items-center gap-1.5 text-[11px] font-medium text-status-warning">
                    <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                    {preview.warnings.length} warning
                    {preview.warnings.length === 1 ? '' : 's'}
                  </p>
                  <ul className="mt-2 flex max-h-32 flex-col gap-1 overflow-auto text-[11px] text-text-primary">
                    {preview.warnings.map((warning, index) => (
                      <li key={`${warning.path}-${index}`} className="break-words">
                        <span className="font-mono text-text-muted">{warning.path}</span>
                        {warning.path ? ' · ' : ''}
                        {warning.message}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              <section className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2">
                <label className="flex min-w-0 flex-col gap-1">
                  <span className={`${labelClassName} inline-flex items-center gap-1.5`}>
                    <FileTypeIcon icon="folder-open" size={14} className="shrink-0" />
                    Destination folder
                  </span>
                  <select
                    aria-label="Import destination folder"
                    value={destination}
                    disabled={applying}
                    onChange={(event) => setDestination(event.target.value)}
                    className={inputClassName}
                  >
                    <option value="">Workspace root</option>
                    {destinationOptions.map((path) => (
                      <option key={path} value={path}>
                        {path}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleBrowseDestination()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border-subtle bg-surface-2 px-3 text-xs font-medium text-text-primary transition-colors hover:bg-surface-2/70 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {browsing ? (
                    <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <FolderSearch className="size-3.5" aria-hidden="true" />
                  )}
                  Browse…
                </button>
              </section>

              <fieldset>
                <legend className={labelClassName}>When a file already exists</legend>
                <div className="mt-2 flex flex-col gap-1.5">
                  {POLICY_OPTIONS.map((option) => (
                    <label
                      key={option.id}
                      className="flex cursor-pointer items-start gap-2 rounded-md border border-border-subtle bg-surface-0/50 px-3 py-2 text-xs transition-colors hover:border-border-subtle"
                    >
                      <input
                        type="radio"
                        name="import-policy"
                        value={option.id}
                        checked={policy === option.id}
                        disabled={applying}
                        onChange={() => setPolicy(option.id)}
                        className="mt-0.5 size-3.5 accent-accent"
                      />
                      <span>
                        <span className="block font-medium text-text-primary">{option.label}</span>
                        <span className="block text-[11px] text-text-muted">{option.hint}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>

              {preview.environments.length > 0 && (
                <section className="rounded-md border border-border-subtle bg-surface-0/50 p-3">
                  <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-text-primary">
                    <input
                      type="checkbox"
                      checked={includeEnvironments}
                      disabled={applying}
                      onChange={(event) => setIncludeEnvironments(event.target.checked)}
                      className="size-3.5 accent-accent"
                    />
                    Include environments
                  </label>
                  <p className="mt-1 text-[11px] text-text-muted">
                    Adds these environments to the workspace:
                  </p>
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {preview.environments.map((name) => (
                      <span
                        key={name}
                        className="inline-flex items-center gap-1 rounded border border-border-subtle bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-text-muted"
                      >
                        <FileTypeIcon icon="environment" size={14} className="shrink-0" />
                        {name}
                      </span>
                    ))}
                  </div>
                </section>
              )}

              {preview.requestCount === 0 && preview.environments.length === 0 && (
                <p
                  role="alert"
                  className="rounded border border-status-warning/30 bg-status-warning/10 px-3 py-2 text-[11px] text-status-warning"
                >
                  This source contains nothing to import.
                </p>
              )}

              {applyError && (
                <p
                  role="alert"
                  className="rounded border border-status-danger/30 bg-status-danger/10 px-3 py-2 text-[11px] leading-relaxed text-status-danger"
                >
                  {applyError}
                </p>
              )}
            </div>
          )}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-border-subtle px-4 py-3">
          <button
            type="button"
            onClick={requestClose}
            disabled={applying}
            className="inline-flex h-8 items-center rounded-md border border-border-subtle bg-surface-2 px-3 text-xs font-medium text-text-primary transition-colors hover:bg-surface-2/70 disabled:opacity-50"
          >
            Cancel
          </button>
          {preview && (
            <button
              type="button"
              disabled={!canApply}
              onClick={() => void handleApply()}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-semibold text-surface-0 transition-colors hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {applying ? (
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Download className="size-3.5" aria-hidden="true" />
              )}
              {applying
                ? 'Importing…'
                : preview.requestCount > 0
                  ? `Import ${preview.requestCount} request${preview.requestCount === 1 ? '' : 's'}`
                  : 'Import environments'}
            </button>
          )}
        </footer>
      </div>
    </Modal>
  )
}
