import type { BodyChunk, HttpResponseMeta, SavedResponse, SendRequestInput } from '@/types'
import { invokeCommand } from './client'

export function sendRequest(input: SendRequestInput): Promise<HttpResponseMeta> {
  return invokeCommand<HttpResponseMeta>('http_send', { input })
}

export function cancelRequest(requestId: string): Promise<boolean> {
  return invokeCommand<boolean>('http_cancel', { requestId })
}

export function readBodyChunk(
  requestId: string,
  offset: number,
  length: number,
): Promise<BodyChunk> {
  return invokeCommand<BodyChunk>('http_response_chunk', { requestId, offset, length })
}

export function saveResponse(requestId: string, destPath: string): Promise<SavedResponse> {
  return invokeCommand<SavedResponse>('http_response_save', { requestId, destPath })
}

export function releaseResponse(requestId: string): Promise<void> {
  return invokeCommand<void>('http_response_release', { requestId })
}
