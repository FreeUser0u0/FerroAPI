import type { LoadedMock, MockLogEntry, MockRoute, MockStatus, MockSummary } from '@/types'
import { invokeCommand } from './client'

export function listMocks(): Promise<MockSummary[]> {
  return invokeCommand<MockSummary[]>('mock_list')
}

export function loadMock(name: string): Promise<LoadedMock> {
  return invokeCommand<LoadedMock>('mock_load', { name })
}

export function createMock(name: string): Promise<LoadedMock> {
  return invokeCommand<LoadedMock>('mock_create', { name })
}

export function saveMock(
  name: string,
  mock: MockRoute,
  baseHash: string,
  force: boolean,
): Promise<LoadedMock> {
  return invokeCommand<LoadedMock>('mock_save', { name, mock, baseHash, force })
}

export function deleteMock(name: string): Promise<void> {
  return invokeCommand<void>('mock_delete', { name })
}

export function startMockServer(): Promise<MockStatus> {
  return invokeCommand<MockStatus>('mock_start')
}

export function stopMockServer(): Promise<MockStatus> {
  return invokeCommand<MockStatus>('mock_stop')
}

export function mockServerStatus(): Promise<MockStatus> {
  return invokeCommand<MockStatus>('mock_status')
}

export function reloadMockServer(): Promise<MockStatus> {
  return invokeCommand<MockStatus>('mock_reload')
}

export function readMockLog(): Promise<MockLogEntry[]> {
  return invokeCommand<MockLogEntry[]>('mock_log')
}

export function clearMockLog(): Promise<void> {
  return invokeCommand<void>('mock_clear_log')
}
