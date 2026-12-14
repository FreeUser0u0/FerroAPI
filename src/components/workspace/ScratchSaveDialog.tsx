import { useSaveRequest } from '@/hooks/useSaveRequest'
import { useSaveStore } from '@/stores/saveStore'
import { useTabsStore } from '@/stores/tabsStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { folderForSelection } from '@/lib/workspaceTree'
import { NameDialog } from './NameDialog'

export function ScratchSaveDialog() {
  const tabId = useSaveStore((state) => state.scratchSaveTabId)
  const closeScratchSave = useSaveStore((state) => state.closeScratchSave)
  const tree = useWorkspaceStore((state) => state.tree)
  const selectedPath = useWorkspaceStore((state) => state.selectedPath)
  const tab = useTabsStore(
    (state) => (tabId ? state.tabs.find((candidate) => candidate.id === tabId) : null) ?? null,
  )
  const { createScratchRequest } = useSaveRequest()

  if (!tabId || !tab) {
    return null
  }

  const folder = folderForSelection(tree?.nodes ?? [], selectedPath)
  const folderLabel = folder === '' ? 'the workspace root' : folder

  return (
    <NameDialog
      open
      title="Save request"
      submitLabel="Save"
      description={
        <>
          Saves this scratch request as a <span className="font-mono">.ferro.json</span> file in{' '}
          <span className="font-mono text-text-primary">{folderLabel}</span>.
        </>
      }
      onSubmit={(name) => createScratchRequest(tabId, name)}
      onCancel={closeScratchSave}
    />
  )
}
