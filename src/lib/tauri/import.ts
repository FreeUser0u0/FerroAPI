import type { ImportApplyInput, ImportDestination, ImportPreview, ImportResult } from '@/types'
import { invokeCommand } from './client'

export function previewImportFile(path: string): Promise<ImportPreview> {
  return invokeCommand<ImportPreview>('import_preview_file', { path })
}

export function previewImportText(text: string, kind?: string): Promise<ImportPreview> {
  return invokeCommand<ImportPreview>('import_preview_text', { text, kind: kind ?? null })
}

export function applyImport(input: ImportApplyInput): Promise<ImportResult> {
  return invokeCommand<ImportResult>('import_apply', { input })
}

export function cancelImport(importId: string): Promise<boolean> {
  return invokeCommand<boolean>('import_cancel', { importId })
}

export function resolveImportDestination(path: string): Promise<ImportDestination> {
  return invokeCommand<ImportDestination>('import_destination', { path })
}
