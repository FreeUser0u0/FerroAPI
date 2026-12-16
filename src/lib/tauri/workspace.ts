import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type {
  CreatedFolder,
  EntryChange,
  LoadedRequest,
  RequestFile,
  SavedRequest,
  WorkspaceChangedEvent,
  WorkspaceFileRef,
  WorkspaceInfo,
  WorkspaceTree,
} from '@/types'
import { invokeCommand } from './client'

export function openWorkspace(path: string): Promise<WorkspaceInfo> {
  return invokeCommand<WorkspaceInfo>('workspace_open', { path })
}

export function restoreWorkspace(): Promise<WorkspaceInfo | null> {
  return invokeCommand<WorkspaceInfo | null>('workspace_restore')
}

export function closeWorkspace(): Promise<void> {
  return invokeCommand<void>('workspace_close')
}

export function getWorkspaceTree(includeEmpty = false): Promise<WorkspaceTree> {
  return invokeCommand<WorkspaceTree>('workspace_tree', { includeEmpty })
}

export function createFolder(parent: string, name: string): Promise<CreatedFolder> {
  return invokeCommand<CreatedFolder>('workspace_create_folder', { parent, name })
}

export function createRequest(
  folder: string,
  name: string,
  request: RequestFile,
): Promise<SavedRequest> {
  return invokeCommand<SavedRequest>('workspace_create_request', { folder, name, request })
}

export function loadRequest(path: string): Promise<LoadedRequest> {
  return invokeCommand<LoadedRequest>('request_load', { path })
}

export function saveRequest(
  path: string,
  request: RequestFile,
  baseHash: string,
  force: boolean,
): Promise<SavedRequest> {
  return invokeCommand<SavedRequest>('request_save', { path, request, baseHash, force })
}

export function deleteEntry(path: string): Promise<void> {
  return invokeCommand<void>('entry_delete', { path })
}

export function renameEntry(path: string, name: string): Promise<EntryChange> {
  return invokeCommand<EntryChange>('workspace_rename', { path, name })
}

export function duplicateEntry(path: string, name?: string): Promise<EntryChange> {
  return invokeCommand<EntryChange>('workspace_duplicate', { path, name: name ?? null })
}

export function moveEntry(path: string, destination: string): Promise<EntryChange> {
  return invokeCommand<EntryChange>('workspace_move', { path, destination })
}

export function relativizeFile(path: string): Promise<WorkspaceFileRef> {
  return invokeCommand<WorkspaceFileRef>('workspace_relativize', { path })
}

/** Subscribe to debounced, echo-suppressed filesystem changes. */
export function onWorkspaceChanged(
  handler: (event: WorkspaceChangedEvent) => void,
): Promise<UnlistenFn> {
  return listen<WorkspaceChangedEvent>('workspace:changed', (event) => handler(event.payload))
}
