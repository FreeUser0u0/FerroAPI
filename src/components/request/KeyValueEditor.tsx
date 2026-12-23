import { Plus, X } from 'lucide-react'
import type { KeyValuePair } from '@/types'
import { inputClassName, labelClassName } from '@/components/ui/formStyles'
import { TemplateVariableInput } from './TemplateVariableInput'

export interface KeyValueEditorProps {
  rows: readonly KeyValuePair[]
  onChange: (rows: KeyValuePair[]) => void
  ariaLabel: string
  addLabel: string
  emptyMessage: string
  keyPlaceholder?: string
  valuePlaceholder?: string
}

export function KeyValueEditor({
  rows,
  onChange,
  ariaLabel,
  addLabel,
  emptyMessage,
  keyPlaceholder = 'Key',
  valuePlaceholder = 'Value',
}: KeyValueEditorProps) {
  function updateRow(index: number, patch: Partial<KeyValuePair>): void {
    onChange(rows.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)))
  }

  function addRow(): void {
    onChange([...rows, { key: '', value: '', enabled: true }])
  }

  function removeRow(index: number): void {
    onChange(rows.filter((_, rowIndex) => rowIndex !== index))
  }

  return (
    <div className="flex flex-col gap-2">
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
              <TemplateVariableInput
                type="text"
                value={row.key}
                disabled={!row.enabled}
                onValueChange={(key) => updateRow(index, { key })}
                aria-label={`${ariaLabel} key ${index + 1}`}
                placeholder={keyPlaceholder}
                spellCheck={false}
                className={inputClassName}
              />
              <TemplateVariableInput
                type="text"
                value={row.value}
                disabled={!row.enabled}
                onValueChange={(value) => updateRow(index, { value })}
                aria-label={`${ariaLabel} value ${index + 1}`}
                placeholder={valuePlaceholder}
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
    </div>
  )
}
