import { useEffect } from 'react'
import type { UnlistenFn } from '@tauri-apps/api/event'
import { onStreamEvent } from '@/lib/tauri/stream'
import { useStreamStore } from '@/stores/streamStore'

/** Applies batched live connection events for every tab. */
export function useStreamEvents(): void {
  useEffect(() => {
    let active = true
    let unlisten: UnlistenFn | null = null

    onStreamEvent((batch) => useStreamStore.getState().applyBatch(batch))
      .then((stop) => {
        if (active) {
          unlisten = stop
        } else {
          stop()
        }
      })
      .catch(() => {
        // Live connections still work; their log just stays quiet.
      })

    return () => {
      active = false
      unlisten?.()
    }
  }, [])
}
