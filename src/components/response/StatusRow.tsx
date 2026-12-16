import { Clock, Database, RefreshCw } from 'lucide-react'
import type { HttpResponseMeta } from '@/types'
import { contentTypeLabel, formatBytes, formatDuration, statusTone } from '@/lib/format'
import { classifyMime, type FileIconId } from '@/lib/fileIcons'
import { FileTypeIcon } from '@/components/ui/FileTypeIcon'
import { statusBadgeClasses, statusDotClasses } from '@/components/ui/statusStyles'

interface StatusRowProps {
  meta: HttpResponseMeta
}

function contentTypeIcon(meta: HttpResponseMeta): FileIconId {
  const fromMime = classifyMime(meta.contentType)
  if (fromMime !== 'file') {
    return fromMime
  }

  if (meta.body.kind === 'binary') {
    return 'binary'
  }

  return meta.body.kind === 'text' ? 'text' : 'file'
}

export function StatusRow({ meta }: StatusRowProps) {
  const tone = statusTone(meta.status)

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-border-subtle bg-surface-1 px-3 py-2 text-[11px] text-text-muted">
      <span
        className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 font-mono font-semibold ${statusBadgeClasses[tone]}`}
        aria-label={`Status ${meta.status} ${meta.statusText}`}
      >
        <span className={`size-1.5 rounded-full ${statusDotClasses[tone]}`} aria-hidden="true" />
        {meta.status} {meta.statusText}
      </span>

      <span className="inline-flex items-center gap-1.5">
        <Clock className="size-3.5" aria-hidden="true" />
        <span className="sr-only">Response time</span>
        {formatDuration(meta.timing.totalMs)}
      </span>

      <span className="inline-flex items-center gap-1.5">
        <Database className="size-3.5" aria-hidden="true" />
        <span className="sr-only">Body size</span>
        {formatBytes(meta.size.bodyBytes)}
      </span>

      <span
        className="inline-flex min-w-0 items-center gap-1.5"
        title={meta.contentType ?? undefined}
      >
        <FileTypeIcon icon={contentTypeIcon(meta)} size={14} className="shrink-0" />
        <span className="sr-only">Content type</span>
        <span className="truncate font-mono">{contentTypeLabel(meta.contentType)}</span>
      </span>

      {meta.redirected && (
        <span
          className="inline-flex items-center gap-1.5 text-status-redirect"
          title={`Final URL: ${meta.finalUrl}`}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
          Redirected
        </span>
      )}
    </div>
  )
}
