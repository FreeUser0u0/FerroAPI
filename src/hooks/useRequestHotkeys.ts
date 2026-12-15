import { useEffect } from 'react'
import { useUiStore } from '@/stores/uiStore'
import { useSaveRequest } from './useSaveRequest'
import { useSendRequest } from './useSendRequest'

/** Ctrl/Cmd+Enter sends, Ctrl/Cmd+S saves and Escape asks to cancel. */
export function useRequestHotkeys(): void {
  const { send, cancel } = useSendRequest()
  const { saveActive } = useSaveRequest()

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      // A blocking dialog owns the keyboard; its own shortcuts must win.
      if (useUiStore.getState().blockingModalCount > 0) {
        return
      }

      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault()
        void send()
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void saveActive()
      } else if (event.key === 'Escape') {
        void cancel()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [send, cancel, saveActive])
}
