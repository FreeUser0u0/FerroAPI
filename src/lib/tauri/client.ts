import { invoke } from '@tauri-apps/api/core'
import type { ErrorCode, FerroError } from '@/types'

/** Typed error thrown by every IPC helper. */
export class IpcError extends Error {
  readonly code: ErrorCode
  readonly detail?: string
  readonly path?: string

  constructor(error: FerroError) {
    super(error.message)
    this.name = 'IpcError'
    this.code = error.code
    this.detail = error.detail
    this.path = error.path
  }
}

export function isFerroError(value: unknown): value is FerroError {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as Partial<FerroError>
  return typeof candidate.code === 'string' && typeof candidate.message === 'string'
}

/**
 * Single entry point for Tauri commands. Converts structured backend errors
 * into `IpcError` and wraps anything unexpected.
 */
export async function invokeCommand<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  try {
    return await invoke<T>(command, args)
  } catch (error) {
    if (isFerroError(error)) {
      throw new IpcError(error)
    }

    throw new IpcError({
      code: 'INTERNAL',
      message: 'Unexpected error while talking to the Rust core',
      detail: String(error),
    })
  }
}
