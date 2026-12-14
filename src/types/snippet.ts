import type { TemplateVariable } from './environment'
import type { RequestFile } from './request'

export const SNIPPET_LANGUAGES = ['curl', 'python', 'javascript'] as const

export type SnippetLanguage = (typeof SNIPPET_LANGUAGES)[number]

export interface SnippetInput {
  request: RequestFile
  language: SnippetLanguage
  environment?: string
  /** Defaults to true on the Rust side. */
  redactSecrets?: boolean
}

export interface SnippetResult {
  language: SnippetLanguage
  code: string
  environment: string | null
  /** Deduplicated, in first-appearance order. */
  used: TemplateVariable[]
  /** Deduplicated, in first-appearance order. */
  missing: string[]
  redacted: boolean
}
