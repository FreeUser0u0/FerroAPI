import { useEffect } from 'react'
import { useSendRequest } from './useSendRequest'

/** Ctrl/Cmd+Enter sends the current draft; Escape asks to cancel it. */
export function useRequestHotkeys(): void {
  const { send, cancel } = useSendRequest()

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault()
        void send()
      } else if (event.key === 'Escape') {
        void cancel()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [send, cancel])
}
