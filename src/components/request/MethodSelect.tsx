import { ChevronDown } from 'lucide-react'
import { HTTP_METHODS, type HttpMethod } from '@/types'
import { methodTextClasses } from '@/components/ui/methodStyles'

interface MethodSelectProps {
  value: HttpMethod
  onChange: (method: HttpMethod) => void
  disabled?: boolean
}

export function MethodSelect({ value, onChange, disabled = false }: MethodSelectProps) {
  return (
    <div className="relative shrink-0">
      <select
        aria-label="HTTP method"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value as HttpMethod)}
        className={`h-9 w-[6.5rem] appearance-none rounded-md border border-border-subtle bg-surface-0 py-0 pl-3 pr-8 font-mono text-xs font-semibold tracking-wide focus:border-accent focus:outline-none disabled:opacity-50 ${methodTextClasses[value]}`}
      >
        {HTTP_METHODS.map((method) => (
          <option key={method} value={method} className="bg-surface-1 font-mono text-text-primary">
            {method}
          </option>
        ))}
      </select>
      <ChevronDown
        className="pointer-events-none absolute right-2 top-1/2 size-3.5 -translate-y-1/2 text-text-muted"
        aria-hidden="true"
      />
    </div>
  )
}
