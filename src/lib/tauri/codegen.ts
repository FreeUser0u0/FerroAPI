import type { SnippetInput, SnippetResult } from '@/types'
import { invokeCommand } from './client'

export function generateSnippet(input: SnippetInput): Promise<SnippetResult> {
  return invokeCommand<SnippetResult>('codegen_snippet', { input })
}
