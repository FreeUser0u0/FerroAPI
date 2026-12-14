import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { LoaderCircle } from 'lucide-react'
import { Modal } from '@/components/ui/Modal'

interface ConfirmDialogProps {
  open: boolean
  title: string
  description: ReactNode
  confirmLabel: string
  tone?: 'default' | 'danger'
  onConfirm: () => Promise<void>
  onCancel: () => void
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  tone = 'default',
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false)
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const titleId = useId()

  useEffect(() => {
    if (open) {
      cancelRef.current?.focus()
    }
  }, [open])

  async function handleConfirm(): Promise<void> {
    if (busy) {
      return
    }

    setBusy(true)
    try {
      await onConfirm()
    } finally {
      setBusy(false)
    }
  }

  const confirmClasses =
    tone === 'danger'
      ? 'bg-status-danger text-surface-0 hover:bg-status-danger/90'
      : 'bg-accent text-surface-0 hover:bg-accent/90'

  return (
    <Modal
      open={open}
      labelledBy={titleId}
      role="alertdialog"
      onClose={() => {
        if (!busy) {
          onCancel()
        }
      }}
    >
      <div className="px-5 py-4">
        <h2 id={titleId} className="text-sm font-semibold text-text-primary">
          {title}
        </h2>
        <div className="mt-2 text-[11px] leading-relaxed text-text-muted">{description}</div>
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-border-subtle px-5 py-3">
        <button
          ref={cancelRef}
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="inline-flex h-8 items-center rounded-md border border-border-subtle bg-surface-2 px-3 text-xs font-medium text-text-primary transition-colors hover:bg-surface-2/70 disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => void handleConfirm()}
          disabled={busy}
          className={`inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-xs font-semibold transition-colors disabled:opacity-50 ${confirmClasses}`}
        >
          {busy && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
          {confirmLabel}
        </button>
      </div>
    </Modal>
  )
}
