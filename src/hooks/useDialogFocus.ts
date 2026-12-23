import { useEffect, type RefObject } from 'react'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(',')

function focusableWithin(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      !element.hasAttribute('hidden') &&
      element.getAttribute('aria-hidden') !== 'true' &&
      element.tabIndex !== -1,
  )
}

/**
 * Gives a dialog initial focus, a Tab focus trap and focus restoration.
 * Attach the ref to the dialog content wrapper; the wrapper is a fallback focus target.
 */
export function useDialogFocus(
  containerRef: RefObject<HTMLElement | null>,
  open: boolean,
  options?: { initialFocusRef?: RefObject<HTMLElement | null> },
): void {
  const initialFocusRef = options?.initialFocusRef

  useEffect(() => {
    if (!open) {
      return
    }

    const container = containerRef.current
    if (!container) {
      return
    }
    const root: HTMLElement = container

    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null

    const preferred =
      initialFocusRef?.current ??
      root.querySelector<HTMLElement>('[data-autofocus]') ??
      focusableWithin(root)[0] ??
      root
    preferred.focus({ preventScroll: true })

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Tab') {
        return
      }

      const focusable = focusableWithin(root)
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (!first || !last) {
        event.preventDefault()
        root.focus({ preventScroll: true })
        return
      }

      const active = document.activeElement

      if (!root.contains(active)) {
        event.preventDefault()
        first.focus({ preventScroll: true })
        return
      }

      if (event.shiftKey && (active === first || active === root)) {
        event.preventDefault()
        last.focus({ preventScroll: true })
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus({ preventScroll: true })
      }
    }

    root.addEventListener('keydown', handleKeyDown)
    return () => {
      root.removeEventListener('keydown', handleKeyDown)
      if (previouslyFocused?.isConnected) {
        previouslyFocused.focus({ preventScroll: true })
      }
    }
  }, [containerRef, initialFocusRef, open])
}
