import { Channel } from '@tauri-apps/api/core'
import type { LoadTestEvent, LoadTestInput, LoadTestStarted } from '@/types'
import { invokeCommand } from './client'

export function startLoadTest(
  input: LoadTestInput,
  onEvent: (event: LoadTestEvent) => void,
): Promise<LoadTestStarted> {
  const channel = new Channel<LoadTestEvent>()
  channel.onmessage = onEvent
  return invokeCommand<LoadTestStarted>('loadtest_start', { input, onEvent: channel })
}

export function cancelLoadTest(runId: string): Promise<boolean> {
  return invokeCommand<boolean>('loadtest_cancel', { runId })
}
