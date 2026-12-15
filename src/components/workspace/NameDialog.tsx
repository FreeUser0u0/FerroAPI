import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { LoaderCircle } from 'lucide-react'
import { validateEntryName } from '@/lib/workspaceTree'
import { inputClassName, labelClassName } from '@/components/ui/formStyles'
import { Modal } from '@/components/ui/Modal'

interface NameDialogProps {
  open: boolean
  title: string
  submitLabel: string
  description?: ReactNode
  initialValue?: string
  hint?: string
  validate?: (name: string) => string | null
  onSubmit: (name: string) => Promise<boolean>
  onCancel: () => void
}

export function NameDialog({
  open,
  title,
  submitLabel,
  description,
  initialValue = '',
  hint,
  validate = validateEntryName,
  onSubmit,
  onCancel,
}: NameDialogProps) {
  const [value, setValue] = useState(initialValue)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const titleId = useId()
  const errorId = useId()

  useEffect(() => {
    if (open) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [open])

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()

    const validation = validate(value)
    if (validation) {
      setError(validation)
      return
    }

    setError(null)
    setSubmitting(true)

    try {
      const succeeded = await onSubmit(value)
      if (!succeeded) {
        setSubmitting(false)
      }
    } catch {
      setError('Something went wrong. Try again.')
      setSubmitting(false)
    }
  }

  return (
    <Modal
      open={open}
      labelledBy={titleId}
      onClose={() => {
        if (!submitting) {
          onCancel()
        }
      }}
    >
      <form onSubmit={(event) => void handleSubmit(event)}>
        <div className="border-b border-border-subtle px-5 py-4">
          <h2 id={titleId} className="text-sm font-semibold text-text-primary">
            {title}
          </h2>
          {description && (
            <div className="mt-1 text-[11px] leading-relaxed text-text-muted">{description}</div>
          )}
        </div>

        <div className="flex flex-col gap-1.5 px-5 py-4">
          <label htmlFor={`${titleId}-name`} className={labelClassName}>
            Name
          </label>
          <input
            ref={inputRef}
            id={`${titleId}-name`}
            type="text"
            value={value}
            onChange={(event) => {
              setValue(event.target.value)
              if (error) {
                setError(null)
              }
            }}
            aria-invalid={error !== null}
            aria-describedby={error ? errorId : undefined}
            autoComplete="off"
            spellCheck={false}
            className={inputClassName}
          />
          {error ? (
            <p id={errorId} className="text-[11px] text-status-danger" role="alert">
              {error}
            </p>
          ) : (
            <p className="text-[11px] text-text-muted">
              {hint ?? "1–120 characters. Letters, numbers, spaces and - _ . ( ) + @ # & ! , ' ."}
            </p>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border-subtle px-5 py-3">
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            className="inline-flex h-8 items-center rounded-md border border-border-subtle bg-surface-2 px-3 text-xs font-medium text-text-primary transition-colors hover:bg-surface-2/70 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting || value.length === 0}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-semibold text-surface-0 transition-colors hover:bg-accent/90 disabled:opacity-50"
          >
            {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
            {submitLabel}
          </button>
        </div>
      </form>
    </Modal>
  )
}
