import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type SyntheticEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { completionPosition, type CompletionPosition } from '@/lib/completionPosition'
import {
  applyTemplateCompletion,
  filterTemplateVariables,
  findTemplateTrigger,
  type TemplateTrigger,
} from '@/lib/templateCompletion'
import { useTemplateVariables } from '@/hooks/useTemplateVariables'
import { useUiStore } from '@/stores/uiStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { VariableCompletionList } from './VariableCompletionList'

type InputProps = Omit<ComponentProps<'input'>, 'value' | 'defaultValue' | 'onChange'>

export interface TemplateVariableInputProps extends InputProps {
  value: string
  onValueChange: (value: string) => void
  /** Set false for fields that must never offer template completion. */
  completion?: boolean
}

/**
 * Text input with `{{` environment-variable completion. Focus never leaves the
 * input: options are accepted with Arrow keys, Enter, Tab or a click.
 */
export function TemplateVariableInput({
  value,
  onValueChange,
  completion = true,
  onKeyDown,
  onBlur,
  onFocus,
  onClick,
  onSelect,
  ...inputProps
}: TemplateVariableInputProps) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listId = useId()
  const { variables, loading, error, ensure } = useTemplateVariables()
  const [trigger, setTrigger] = useState<TemplateTrigger | null>(null)
  const [position, setPosition] = useState<CompletionPosition | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)

  const filtered = useMemo(
    () => filterTemplateVariables(variables, trigger?.query ?? ''),
    [trigger?.query, variables],
  )
  const safeActiveIndex = filtered.length === 0 ? 0 : Math.min(activeIndex, filtered.length - 1)
  const open = trigger !== null

  useEffect(() => {
    if (!open) {
      return
    }

    const close = (): void => setTrigger(null)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [open])

  function updateTrigger(nextValue: string, cursor: number, element: HTMLInputElement): void {
    if (!completion) {
      setTrigger(null)
      return
    }

    const found = findTemplateTrigger(nextValue, cursor)
    if (!found || !trigger || found.start !== trigger.start || found.query !== trigger.query) {
      setActiveIndex(0)
    }
    setTrigger(found)
    if (!found) {
      return
    }

    setPosition(completionPosition(element.getBoundingClientRect()))
    ensure()
  }

  function accept(name: string): void {
    const input = inputRef.current
    if (!trigger || !input) {
      return
    }

    const cursor = input.selectionStart ?? value.length
    const applied = applyTemplateCompletion(value, trigger.start, cursor, name)
    onValueChange(applied.value)
    setTrigger(null)
    input.focus({ preventScroll: true })

    requestAnimationFrame(() => {
      input.focus({ preventScroll: true })
      input.setSelectionRange(applied.cursor, applied.cursor)
    })
  }

  function handleChange(event: SyntheticEvent<HTMLInputElement>): void {
    const next = event.currentTarget.value
    onValueChange(next)
    updateTrigger(next, event.currentTarget.selectionStart ?? next.length, event.currentTarget)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    onKeyDown?.(event)
    if (!trigger || event.defaultPrevented || event.nativeEvent.isComposing) {
      return
    }

    if (event.ctrlKey || event.metaKey || event.altKey) {
      return
    }

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (filtered.length === 0) {
        return
      }
      const delta = event.key === 'ArrowDown' ? 1 : -1
      setActiveIndex((current) => {
        const base = Math.min(current, filtered.length - 1)
        const next = (base + delta + filtered.length) % filtered.length
        return next
      })
      return
    }

    if (event.key === 'Enter' || event.key === 'Tab') {
      const selected = filtered[safeActiveIndex]
      if (selected) {
        event.preventDefault()
        accept(selected.name)
      } else if (
        event.key === 'Enter' &&
        variables.length === 0 &&
        !loading &&
        !error &&
        useWorkspaceStore.getState().info !== null
      ) {
        event.preventDefault()
        setTrigger(null)
        useUiStore.getState().openEnvironmentManager()
      } else {
        setTrigger(null)
      }
      return
    }

    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setTrigger(null)
    }
  }

  function handleFocus(event: FocusEvent<HTMLInputElement>): void {
    onFocus?.(event)
    const input = event.currentTarget
    updateTrigger(input.value, input.selectionStart ?? input.value.length, input)
  }

  function handleBlur(event: FocusEvent<HTMLInputElement>): void {
    setTrigger(null)
    onBlur?.(event)
  }

  function handleClick(event: MouseEvent<HTMLInputElement>): void {
    onClick?.(event)
    const input = event.currentTarget
    updateTrigger(input.value, input.selectionStart ?? input.value.length, input)
  }

  function handleSelect(event: SyntheticEvent<HTMLInputElement>): void {
    onSelect?.(event)
    const input = event.currentTarget
    updateTrigger(input.value, input.selectionStart ?? input.value.length, input)
  }

  const ariaProps = completion
    ? {
        role: 'combobox' as const,
        'aria-autocomplete': 'list' as const,
        'aria-haspopup': 'listbox' as const,
        'aria-expanded': open,
        'aria-controls': open && filtered.length > 0 ? listId : undefined,
        'aria-activedescendant':
          open && filtered.length > 0 ? `${listId}-option-${safeActiveIndex}` : undefined,
      }
    : {}

  return (
    <>
      <input
        {...inputProps}
        {...ariaProps}
        ref={inputRef}
        value={value}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onFocus={handleFocus}
        onBlur={handleBlur}
        onClick={handleClick}
        onSelect={handleSelect}
      />

      {open &&
        position &&
        createPortal(
          <div
            className="fixed z-[60]"
            style={{ left: position.left, top: position.top, width: position.width }}
            onMouseDown={(event) => event.preventDefault()}
          >
            <VariableCompletionList
              listId={listId}
              variables={filtered}
              hasVariables={variables.length > 0}
              query={trigger.query}
              activeIndex={safeActiveIndex}
              loading={loading}
              error={error}
              onSelect={accept}
              onActiveIndexChange={setActiveIndex}
              onDismiss={() => setTrigger(null)}
            />
          </div>,
          document.body,
        )}
    </>
  )
}
