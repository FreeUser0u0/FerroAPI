import { useId } from 'react'
import { Check } from 'lucide-react'
import { THEMES, type ThemeMeta } from '@/lib/themes'
import type { ThemeId } from '@/types'

interface ThemePickerProps {
  value: ThemeId
  onChange: (theme: ThemeId) => void
}

function ThemePreview({ theme, selected }: { theme: ThemeMeta; selected: boolean }) {
  const { swatches } = theme

  return (
    <span
      aria-hidden="true"
      className="relative flex h-14 flex-col justify-between overflow-hidden rounded-md border p-1.5"
      style={{ background: swatches.background, borderColor: swatches.border }}
    >
      <span className="flex items-center gap-1">
        <span className="h-1.5 w-9 rounded-full" style={{ background: swatches.accent }} />
        <span
          className="h-1.5 w-12 rounded-full"
          style={{ background: swatches.text, opacity: 0.85 }}
        />
        <span
          className="h-1.5 w-6 rounded-full"
          style={{ background: swatches.muted, opacity: 0.7 }}
        />
      </span>
      <span
        className="flex items-center gap-1.5 rounded px-1.5 py-1"
        style={{ background: swatches.surface, border: `1px solid ${swatches.border}` }}
      >
        <span
          className="font-mono text-[8px] font-bold leading-none"
          style={{ color: swatches.get }}
        >
          GET
        </span>
        <span
          className="font-mono text-[8px] font-bold leading-none"
          style={{ color: swatches.post }}
        >
          POST
        </span>
        <span
          className="ml-auto h-1 w-10 rounded-full"
          style={{ background: swatches.muted, opacity: 0.65 }}
        />
      </span>
      {selected && (
        <span
          className="absolute right-1.5 top-1.5 grid size-4 place-items-center rounded-full"
          style={{ background: swatches.accent, color: swatches.background }}
        >
          <Check className="size-3" strokeWidth={3} />
        </span>
      )}
    </span>
  )
}

export function ThemePicker({ value, onChange }: ThemePickerProps) {
  const idPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const groupName = `theme-picker-${idPrefix}`

  return (
    <fieldset className="min-w-0">
      <legend className="sr-only">Theme</legend>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {THEMES.map((theme) => {
          const selected = theme.id === value
          const descriptionId = `${groupName}-${theme.id}-description`

          return (
            <label key={theme.id} className="block cursor-pointer">
              <input
                type="radio"
                name={groupName}
                value={theme.id}
                checked={selected}
                onChange={() => onChange(theme.id)}
                aria-label={theme.label}
                aria-describedby={descriptionId}
                className="peer sr-only"
              />
              <span
                className={`block rounded-lg border p-2 transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent ${
                  selected
                    ? 'border-accent bg-accent/10 ring-1 ring-accent/30'
                    : 'border-border-subtle bg-surface-0 hover:border-accent/50 hover:bg-surface-2/60'
                }`}
              >
                <ThemePreview theme={theme} selected={selected} />
                <span className="mt-2 flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-medium text-text-primary">
                    {theme.label}
                  </span>
                  <span className="shrink-0 text-[9px] font-medium uppercase tracking-wide text-text-muted">
                    {theme.appearance}
                  </span>
                </span>
                <span
                  id={descriptionId}
                  className="mt-0.5 line-clamp-2 block text-[10px] leading-snug text-text-muted"
                >
                  {theme.description}
                </span>
              </span>
            </label>
          )
        })}
      </div>
    </fieldset>
  )
}
