import { useId, useState } from 'react'
import { Eye, EyeOff, Plus, X } from 'lucide-react'
import type { EnvironmentValue } from '@/types'
import { inputClassName, labelClassName, panelHeadingClassName } from '@/components/ui/formStyles'

interface EnvironmentValueEditorProps {
  title: string
  environmentName: string
  rows: readonly EnvironmentValue[]
  onChange: (rows: EnvironmentValue[]) => void
  ariaLabel: string
  addLabel: string
  emptyMessage: string
  secret?: boolean
}

/**
 * Environment row editor. Mirrors the request key/value editor, with password
 * inputs and one shared reveal toggle for the secrets section.
 */
export function EnvironmentValueEditor({
  title,
  environmentName,
  rows,
  onChange,
  ariaLabel,
  addLabel,
  emptyMessage,
  secret = false,
}: EnvironmentValueEditorProps) {
  const headingId = useId()
  const [revealed, setRevealed] = useState(false)

  function updateRow(index: number, patch: Partial<EnvironmentValue>): void {
    onChange(rows.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)))
  }

  function addRow(): void {
    onChange([...rows, { key: '', value: '', enabled: true }])
  }

  function removeRow(index: number): void {
    onChange(rows.filter((_, rowIndex) => rowIndex !== index))
  }

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 id={headingId} className={panelHeadingClassName}>
          {title}
        </h3>
        {secret && (
          <button
            type="button"
            onClick={() => setRevealed((current) => !current)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-[11px] font-medium text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            {revealed ? (
              <EyeOff className="size-3" aria-hidden="true" />
            ) : (
              <Eye className="size-3" aria-hidden="true" />
            )}
            {revealed ? 'Hide secret values' : 'Show secret values'}
          </button>
        )}
      </div>

      <p className="text-[11px] leading-relaxed text-text-muted">
        {secret ? (
          <>
            Stored in{' '}
            <span className="font-mono text-text-primary">{environmentName}.secrets.json</span> and
            ignored by Git.
          </>
        ) : (
          'Tracked in Git.'
        )}
      </p>

      <div className="grid grid-cols-[1.5rem_minmax(0,1fr)_minmax(0,1.4fr)_1.75rem] items-center gap-2 px-0.5">
        <span className="sr-only">Enabled</span>
        <span className={labelClassName}>Key</span>
        <span className={labelClassName}>Value</span>
        <span className="sr-only">Actions</span>
      </div>

      {rows.length === 0 ? (
        <div className="rounded-md border border-dashed border-border-subtle bg-surface-1/40 px-3 py-4 text-xs text-text-muted">
          {emptyMessage}
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {rows.map((row, index) => (
            <div
              key={index}
              className="grid grid-cols-[1.5rem_minmax(0,1fr)_minmax(0,1.4fr)_1.75rem] items-center gap-2"
            >
              <input
                type="checkbox"
                checked={row.enabled}
                onChange={(event) => updateRow(index, { enabled: event.target.checked })}
                aria-label={`Enable ${ariaLabel} ${index + 1}`}
                className="size-4 justify-self-center rounded border-border-subtle bg-surface-0 accent-accent"
              />
              <input
                type="text"
                value={row.key}
                disabled={!row.enabled}
                onChange={(event) => updateRow(index, { key: event.target.value })}
                aria-label={`${ariaLabel} key ${index + 1}`}
                placeholder="Key"
                spellCheck={false}
                className={inputClassName}
              />
              <input
                type={secret && !revealed ? 'password' : 'text'}
                value={row.value}
                disabled={!row.enabled}
                onChange={(event) => updateRow(index, { value: event.target.value })}
                aria-label={`${ariaLabel} value ${index + 1}`}
                placeholder="Value"
                autoComplete="off"
                spellCheck={false}
                className={inputClassName}
              />
              <button
                type="button"
                onClick={() => removeRow(index)}
                aria-label={`Remove ${ariaLabel} ${index + 1}`}
                title="Remove row"
                className="grid size-7 place-items-center justify-self-center rounded-md text-text-muted transition-colors hover:bg-status-danger/10 hover:text-status-danger focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}

      <div>
        <button
          type="button"
          onClick={addRow}
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-accent transition-colors hover:bg-accent/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          <Plus className="size-3.5" aria-hidden="true" />
          {addLabel}
        </button>
      </div>
    </section>
  )
}
