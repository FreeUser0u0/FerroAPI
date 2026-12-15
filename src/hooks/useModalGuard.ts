import { useEffect } from 'react'
import { useUiStore } from '@/stores/uiStore'

/**
 * Marks an open modal as blocking so global request hotkeys stay inert while
 * the dialog is on screen. StrictMode-safe: every push has a matching pop.
 */
export function useModalGuard(open: boolean): void {
  useEffect(() => {
    if (!open) {
      return
    }

    useUiStore.getState().pushBlockingModal()
    return () => useUiStore.getState().popBlockingModal()
  }, [open])
}
