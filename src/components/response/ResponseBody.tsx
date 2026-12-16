import { Save } from 'lucide-react'
import type { HttpResponseMeta } from '@/types'
import type { BodyViewMode } from '@/stores/responseStore'
import {
  bodyLanguageForContentType,
  formatBytes,
  isJsonContentType,
  prettyJson,
} from '@/lib/format'
import { classifyMime, type FileIconId } from '@/lib/fileIcons'
import { FileTypeIcon } from '@/components/ui/FileTypeIcon'
import { CodeEditor } from '@/components/request/CodeEditor'

const MAX_PRETTY_BYTES = 2 * 1024 * 1024

function responseFormatIcon(meta: HttpResponseMeta): FileIconId {
  if (meta.contentType) {
    return classifyMime(meta.contentType)
  }

  return meta.body.kind === 'text' ? 'text' : 'file'
}

interface ResponseBodyProps {
  meta: HttpResponseMeta
  viewMode: BodyViewMode
  onViewModeChange: (mode: BodyViewMode) => void
  onSave: () => void
  saving: boolean
  onCopy: () => void
}

export function ResponseBody({
  meta,
  viewMode,
  onViewModeChange,
  onSave,
  saving,
  onCopy,
}: ResponseBodyProps) {
  const { body, contentType } = meta

  if (body.kind === 'empty' || (body.kind === 'text' && body.preview === '')) {
    return <EmptyBody />
  }

  if (body.kind === 'binary') {
    const classified = classifyMime(contentType)
    const binaryIcon: FileIconId = classified === 'file' ? 'binary' : classified

    return (
      <div className="flex h-full items-center justify-center overflow-auto p-6">
        <div className="max-w-md rounded-md border border-border-subtle bg-surface-1/50 p-5 text-center">
          <FileTypeIcon icon={binaryIcon} size={24} className="mx-auto" />
          <p className="mt-3 text-sm font-medium text-text-primary">Binary response</p>
          <p className="mt-1 text-xs text-text-muted">
            {formatBytes(body.totalBytes)} · {contentType ?? 'unknown content type'}
          </p>
          <p className="mt-2 text-[11px] text-text-muted">
            The preview is not rendered as text. Save the response to inspect the full body.
          </p>
          <button
            type="button"
            onClick={onSave}
            disabled={saving}
            className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-semibold text-surface-0 transition-colors hover:bg-accent/90 disabled:opacity-50"
          >
            <Save className="size-3.5" aria-hidden="true" />
            {saving ? 'Saving…' : 'Save response'}
          </button>
        </div>
      </div>
    )
  }

  const canPretty = isJsonContentType(contentType) && body.totalBytes < MAX_PRETTY_BYTES
  const effectiveView: BodyViewMode = viewMode === 'pretty' && canPretty ? 'pretty' : 'raw'
  const pretty = effectiveView === 'pretty' ? prettyJson(body.preview) : null
  const prettyFailed = effectiveView === 'pretty' && pretty === null
  const displayValue = pretty ?? body.preview
  const language =
    effectiveView === 'pretty' ? 'json' : bodyLanguageForContentType(meta.contentType)

  return (
    <div className="flex h-full min-h-0 flex-col">
      {body.previewTruncated && (
        <div className="shrink-0 border-b border-status-warning/30 bg-status-warning/10 px-3 py-1.5 text-[11px] text-status-warning">
          Showing a truncated preview of {formatBytes(body.totalBytes)}. Save the response to get
          the full body.
        </div>
      )}

      <div className="flex h-8 shrink-0 items-center justify-between border-b border-border-subtle bg-surface-1/40 px-2">
        <div className="flex items-center gap-1.5">
          <FileTypeIcon icon={responseFormatIcon(meta)} size={14} className="ml-0.5 shrink-0" />
          <div className="flex items-center gap-1" role="group" aria-label="Body view mode">
            <button
              type="button"
              aria-pressed={effectiveView === 'pretty'}
              disabled={!canPretty}
              onClick={() => onViewModeChange('pretty')}
              title={
                canPretty
                  ? 'Pretty-print JSON'
                  : 'Pretty view is available for JSON bodies under 2 MB'
              }
              className={`rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                effectiveView === 'pretty'
                  ? 'bg-surface-2 text-text-primary'
                  : 'text-text-muted hover:text-text-primary'
              } disabled:cursor-not-allowed disabled:opacity-40`}
            >
              Pretty
            </button>
            <button
              type="button"
              aria-pressed={effectiveView === 'raw'}
              onClick={() => onViewModeChange('raw')}
              className={`rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                effectiveView === 'raw'
                  ? 'bg-surface-2 text-text-primary'
                  : 'text-text-muted hover:text-text-primary'
              }`}
            >
              Raw
            </button>
          </div>
        </div>

        <button
          type="button"
          onClick={onCopy}
          className="rounded px-2 py-1 text-[11px] font-medium text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary"
        >
          Copy body
        </button>
      </div>

      {prettyFailed && (
        <div className="shrink-0 border-b border-status-warning/30 bg-status-warning/10 px-3 py-1.5 text-[11px] text-status-warning">
          The response body is not valid JSON, so the raw text is shown.
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-hidden bg-surface-0">
        <CodeEditor
          value={displayValue}
          language={language}
          readOnly
          ariaLabel="Response body"
          className="h-full"
        />
      </div>
    </div>
  )
}

function EmptyBody() {
  return (
    <div className="flex h-full items-center justify-center p-6 text-center">
      <div>
        <FileTypeIcon icon="none" size={20} className="mx-auto text-text-muted" />
        <p className="mt-2 text-xs font-medium text-text-primary">Empty response body</p>
        <p className="mt-1 text-[11px] text-text-muted">
          The server returned headers but no body content.
        </p>
      </div>
    </div>
  )
}
