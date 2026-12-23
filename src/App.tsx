import { useEffect, useState, type CSSProperties } from 'react'
import { Group, Panel, Separator } from 'react-resizable-panels'
import { Toaster } from 'sonner'
import { CookieJarPanel } from '@/components/cookies/CookieJarPanel'
import { HistoryPanel } from '@/components/history/HistoryPanel'
import { Sidebar } from '@/components/layout/Sidebar'
import { StatusBar } from '@/components/layout/StatusBar'
import { TabStrip } from '@/components/layout/TabStrip'
import { RequestPanel } from '@/components/request/RequestPanel'
import { ResponsePanel } from '@/components/response/ResponsePanel'
import { ConflictDialog } from '@/components/workspace/ConflictDialog'
import { ScratchSaveDialog } from '@/components/workspace/ScratchSaveDialog'
import { useRequestHotkeys } from '@/hooks/useRequestHotkeys'
import { useStreamEvents } from '@/hooks/useStreamEvents'
import { useThemeStore } from '@/stores/themeStore'
import { useUiStore } from '@/stores/uiStore'

const toasterStyle = {
  '--normal-bg': 'var(--color-surface-1)',
  '--normal-border': 'var(--color-border-subtle)',
  '--normal-bg-hover': 'var(--color-surface-2)',
  '--normal-border-hover': 'var(--color-border-subtle)',
  '--normal-text': 'var(--color-text-primary)',
} as CSSProperties

function App() {
  useRequestHotkeys()
  useStreamEvents()

  const themeMode = useThemeStore((state) => state.mode)
  const activePanel = useUiStore((state) => state.activePanel)

  useEffect(() => {
    const themeStore = useThemeStore.getState()
    themeStore.setTheme(themeStore.theme)
  }, [])

  const [initialLayout] = useState(() => ({
    sidebarWidth: useUiStore.getState().sidebarWidth,
    requestPanelSize: useUiStore.getState().requestPanelSize,
    responsePanelSize: useUiStore.getState().responsePanelSize,
  }))
  const setSidebarWidth = useUiStore((state) => state.setSidebarWidth)
  const setPanelSizes = useUiStore((state) => state.setPanelSizes)

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface-0 text-text-primary">
      <div className="min-h-0 flex-1">
        <Group orientation="horizontal" className="h-full w-full">
          <Panel
            id="sidebar"
            defaultSize={initialLayout.sidebarWidth}
            minSize={220}
            maxSize={420}
            onResize={(size) => setSidebarWidth(size.inPixels)}
            className="min-h-0"
          >
            <Sidebar />
          </Panel>

          <Separator
            id="sidebar-separator"
            className="w-1 bg-border-subtle/70 transition-colors hover:bg-accent/60 focus-visible:bg-accent focus-visible:outline-none"
          />

          <Panel id="main" minSize="45%" className="min-h-0 min-w-0">
            <main className="flex h-full min-h-0 min-w-0 flex-col">
              <TabStrip />

              <div className="min-h-0 flex-1">
                <Group
                  orientation="vertical"
                  className="h-full w-full"
                  defaultLayout={{
                    request: initialLayout.requestPanelSize,
                    response: initialLayout.responsePanelSize,
                  }}
                  onLayoutChanged={(layout) => {
                    const requestSize = layout.request
                    const responseSize = layout.response

                    if (typeof requestSize === 'number' && typeof responseSize === 'number') {
                      setPanelSizes(requestSize, responseSize)
                    }
                  }}
                >
                  <Panel id="request" minSize="25%" className="min-h-0">
                    <RequestPanel />
                  </Panel>

                  <Separator
                    id="request-separator"
                    className="h-1 bg-border-subtle/70 transition-colors hover:bg-accent/60 focus-visible:bg-accent focus-visible:outline-none"
                  />

                  <Panel id="response" minSize="20%" className="min-h-0">
                    <ResponsePanel />
                  </Panel>
                </Group>
              </div>
            </main>
          </Panel>
        </Group>
      </div>

      <StatusBar />

      <ConflictDialog />
      <ScratchSaveDialog />

      {activePanel === 'history' && (
        <HistoryPanel onClose={() => useUiStore.getState().setActivePanel(null)} />
      )}
      {activePanel === 'cookies' && (
        <CookieJarPanel onClose={() => useUiStore.getState().setActivePanel(null)} />
      )}

      <Toaster
        theme={themeMode}
        position="bottom-right"
        closeButton
        style={toasterStyle}
        toastOptions={{
          style: {
            background: 'var(--color-surface-1)',
            border: '1px solid var(--color-border-subtle)',
            color: 'var(--color-text-primary)',
          },
        }}
      />
    </div>
  )
}

export default App
