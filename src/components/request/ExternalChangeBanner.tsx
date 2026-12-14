import { FileWarning, LoaderCircle, RotateCcw, Save, TriangleAlert } from 'lucide-react'
import type { ExternalChange } from '@/stores/tabsStore'

interface ExternalChangeBannerProps {
  change: ExternalChange
  saving: boolean
  onReload: () => void
  onSave: () => void
}

export function ExternalChangeBanner({
  change,
  saving,
  onReload,
  onSave,
}: ExternalChangeBannerProps) {
  const deleted = change === 'deleted'
  const Icon = deleted ? FileWarning : TriangleAlert

  return (
    <div
      role="alert"
      className={`flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2 text-[11px] ${
        deleted
          ? 'border-status-danger/30 bg-status-danger/10 text-status-danger'
          : 'border-status-warning/30 bg-status-warning/10 text-status-warning'
      }`}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="font-semibold">
        {deleted ? 'File was deleted' : 'This file changed on disk'}
      </span>
      <span className="min-w-0 flex-1 text-text-muted">
        {deleted
          ? 'Your draft is still here. Saving will report that the file no longer exists.'
          : 'Your edits are kept. Reload from disk to discard them, or save anyway to overwrite the file.'}
      </span>

      {!deleted && (
        <button
          type="button"
          onClick={onReload}
          disabled={saving}
          className="inline-flex h-6 items-center gap-1 rounded border border-border-subtle bg-surface-1 px-2 font-medium text-text-primary transition-colors hover:bg-surface-2 disabled:opacity-50"
        >
          <RotateCcw className="size-3" aria-hidden="true" />
          Reload from disk
        </button>
      )}

      <button
        type="button"
        onClick={onSave}
        disabled={saving}
        className="inline-flex h-6 items-center gap-1 rounded border border-status-warning/40 bg-surface-1 px-2 font-medium text-text-primary transition-colors hover:bg-surface-2 disabled:opacity-50"
      >
        {saving ? (
          <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
        ) : (
          <Save className="size-3" aria-hidden="true" />
        )}
        Save anyway
      </button>
    </div>
  )
}
