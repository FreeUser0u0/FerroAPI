import { useState } from 'react'
import {
  Code2,
  Eye,
  Gauge,
  Globe,
  History,
  LoaderCircle,
  PlugZap,
  Send,
  Square,
} from 'lucide-react'
import { useSaveRequest } from '@/hooks/useSaveRequest'
import { useSendRequest } from '@/hooks/useSendRequest'
import { buildUrl } from '@/lib/urlQuery'
import { useRequestStore } from '@/stores/requestStore'
import { connectStream, disconnectStream } from '@/stores/streamController'
import { useStreamStore } from '@/stores/streamStore'
import { useTabsStore } from '@/stores/tabsStore'
import { useUiStore } from '@/stores/uiStore'
import type { RequestTransport } from '@/types'
import { AuthEditor } from './AuthEditor'
import { BodyEditor } from './BodyEditor'
import { ExternalChangeBanner } from './ExternalChangeBanner'
import { KeyValueEditor } from './KeyValueEditor'
import { LoadTestDialog } from './LoadTestDialog'
import { MethodSelect } from './MethodSelect'
import { SnippetDialog } from './SnippetDialog'
import { TemplatePreviewDialog } from './TemplatePreviewDialog'
import { TemplateVariableInput } from './TemplateVariableInput'

const REQUEST_TABS = [
  { id: 'params', label: 'Params' },
  { id: 'headers', label: 'Headers' },
  { id: 'auth', label: 'Auth' },
  { id: 'body', label: 'Body' },
] as const

const TRANSPORT_OPTIONS: ReadonlyArray<{ id: RequestTransport; label: string }> = [
  { id: 'http', label: 'HTTP' },
  { id: 'websocket', label: 'WebSocket' },
  { id: 'sse', label: 'SSE' },
]

const URL_PLACEHOLDERS: Record<RequestTransport, string> = {
  http: 'https://api.example.com/users?page=1',
  websocket: 'wss://api.example.com/socket',
  sse: 'https://api.example.com/events',
}

const STREAM_OPEN_STATUSES = new Set(['connecting', 'open', 'reconnecting'])

const TOOL_BUTTON_CLASS =
  'grid size-9 place-items-center rounded-md text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent'

const PRIMARY_BUTTON_CLASS =
  'inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md bg-accent px-3.5 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50'

const DANGER_BUTTON_CLASS =
  'inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-status-danger/40 bg-status-danger/10 px-3 text-xs font-semibold text-status-danger transition-colors hover:bg-status-danger/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-status-danger'

const CONTROL_CLASS =
  'h-9 rounded-md border border-border-subtle bg-surface-0 text-xs text-text-primary transition-colors hover:border-text-muted/35 focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/20 disabled:cursor-not-allowed disabled:opacity-60'

type RequestTabId = (typeof REQUEST_TABS)[number]['id']

export function RequestPanel() {
  const method = useRequestStore((state) => state.draft.method)
  const baseUrl = useRequestStore((state) => state.draft.url)
  const params = useRequestStore((state) => state.draft.params)
  const headers = useRequestStore((state) => state.draft.headers)
  const transport = useRequestStore((state) => state.draft.transport ?? 'http')
  const sending = useRequestStore((state) => state.sending)
  const setTransport = useRequestStore((state) => state.setTransport)
  const setMethod = useRequestStore((state) => state.setMethod)
  const setUrl = useRequestStore((state) => state.setUrl)
  const setParams = useRequestStore((state) => state.setParams)
  const setHeaders = useRequestStore((state) => state.setHeaders)
  const { send, cancel } = useSendRequest()
  const { saveTab, reloadTab } = useSaveRequest()
  const activeTabId = useTabsStore((state) => state.activeTabId)
  const fileTab = useTabsStore(
    (state) => state.tabs.find((tab) => tab.id === state.activeTabId) ?? null,
  )
  const connection = useStreamStore((state) => state.byTab[activeTabId] ?? null)

  const [activeTab, setActiveTab] = useState<RequestTabId>('params')
  const [urlFocused, setUrlFocused] = useState(false)
  const [urlInput, setUrlInput] = useState('')
  const [previewOpen, setPreviewOpen] = useState(false)
  const [snippetOpen, setSnippetOpen] = useState(false)
  const [loadTestOpen, setLoadTestOpen] = useState(false)

  const isHttp = transport === 'http'
  const streamActive = connection !== null && STREAM_OPEN_STATUSES.has(connection.status)
  const editsLocked = sending || streamActive

  const displayUrl = buildUrl(baseUrl, params)
  const shownUrl = urlFocused ? urlInput : displayUrl

  function handleUrlChange(value: string): void {
    setUrlInput(value)
    setUrl(value)
  }

  function handleTransportChange(next: RequestTransport): void {
    if (next === transport || sending) {
      return
    }

    if (connection) {
      void disconnectStream(activeTabId)
      useStreamStore.getState().remove(activeTabId)
    }

    setTransport(next)
  }

  return (
    <section className="flex h-full min-h-0 flex-col bg-surface-0" aria-label="Request builder">
      {fileTab?.externalChange && (
        <ExternalChangeBanner
          change={fileTab.externalChange}
          saving={fileTab.saving}
          onReload={() => void reloadTab(fileTab.id)}
          onSave={() => void saveTab(fileTab.id, true)}
        />
      )}

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle bg-surface-1 px-3 py-2">
        <select
          aria-label="Request transport"
          value={transport}
          disabled={editsLocked}
          onChange={(event) => handleTransportChange(event.target.value as RequestTransport)}
          className={`${CONTROL_CLASS} shrink-0 px-2.5 font-medium`}
        >
          {TRANSPORT_OPTIONS.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </select>

        {isHttp && <MethodSelect value={method} onChange={setMethod} disabled={sending} />}

        <div className="relative min-w-48 flex-1">
          <Globe
            className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-text-muted"
            aria-hidden="true"
          />
          <TemplateVariableInput
            type="text"
            value={shownUrl}
            onValueChange={handleUrlChange}
            onFocus={() => {
              setUrlFocused(true)
              setUrlInput(displayUrl)
            }}
            onBlur={() => setUrlFocused(false)}
            aria-label="Request URL"
            placeholder={URL_PLACEHOLDERS[transport]}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            disabled={editsLocked}
            className={`${CONTROL_CLASS} w-full pl-9 pr-3 font-mono placeholder:text-text-muted/60`}
          />
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => useUiStore.getState().setActivePanel('history')}
            aria-label="Open request history"
            title="Request history"
            className={TOOL_BUTTON_CLASS}
          >
            <History className="size-3.5" aria-hidden="true" />
          </button>

          {isHttp && (
            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={() => setPreviewOpen(true)}
                aria-label="Preview resolved request"
                title="Preview resolved request"
                className={TOOL_BUTTON_CLASS}
              >
                <Eye className="size-3.5" aria-hidden="true" />
              </button>

              <button
                type="button"
                onClick={() => setSnippetOpen(true)}
                aria-label="Generate code snippet"
                title="Generate code snippet"
                className={TOOL_BUTTON_CLASS}
              >
                <Code2 className="size-3.5" aria-hidden="true" />
              </button>

              <button
                type="button"
                onClick={() => setLoadTestOpen(true)}
                aria-label="Run load test"
                title="Run load test"
                className={TOOL_BUTTON_CLASS}
              >
                <Gauge className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          {isHttp ? (
            <>
              <button
                type="button"
                onClick={() => void send()}
                disabled={sending}
                title="Send request (Ctrl+Enter)"
                className={PRIMARY_BUTTON_CLASS}
              >
                {sending ? (
                  <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Send className="size-3.5" aria-hidden="true" />
                )}
                Send
              </button>

              {sending && (
                <button
                  type="button"
                  onClick={() => void cancel()}
                  title="Cancel request (Esc)"
                  className={DANGER_BUTTON_CLASS}
                >
                  <Square className="size-3" aria-hidden="true" />
                  Cancel
                </button>
              )}
            </>
          ) : streamActive ? (
            <button
              type="button"
              onClick={() => void disconnectStream()}
              title="Disconnect (Esc)"
              className={DANGER_BUTTON_CLASS}
            >
              <Square className="size-3" aria-hidden="true" />
              Disconnect
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void connectStream()}
              title="Connect (Ctrl+Enter)"
              className={PRIMARY_BUTTON_CLASS}
            >
              <PlugZap className="size-3.5" aria-hidden="true" />
              Connect
            </button>
          )}
        </div>
      </div>

      <div
        role="tablist"
        aria-label="Request sections"
        className="flex h-9 shrink-0 items-stretch gap-0.5 border-b border-border-subtle bg-surface-1 px-2"
      >
        {REQUEST_TABS.map((tab) => {
          const isActive = tab.id === activeTab

          return (
            <button
              key={tab.id}
              id={`request-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={isActive}
              aria-controls={`request-panel-${tab.id}`}
              onClick={() => setActiveTab(tab.id)}
              className={`relative inline-flex items-center px-3 text-[11px] font-medium uppercase tracking-wide transition-colors after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-t focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${
                isActive
                  ? 'text-text-primary after:bg-accent'
                  : 'text-text-muted after:bg-transparent hover:text-text-primary'
              }`}
            >
              {tab.label}
            </button>
          )
        })}
      </div>

      <div
        role="tabpanel"
        id={`request-panel-${activeTab}`}
        aria-labelledby={`request-tab-${activeTab}`}
        className="min-h-0 flex-1 overflow-hidden"
      >
        {activeTab === 'params' && (
          <div className="h-full overflow-auto p-4">
            <p className="mb-3 max-w-2xl text-[11px] leading-relaxed text-text-muted">
              Query params stay in sync with the URL. Disabled rows are kept in the draft but are
              not added to the URL.
            </p>
            <KeyValueEditor
              rows={params}
              onChange={setParams}
              ariaLabel="Query parameter"
              addLabel="Add parameter"
              emptyMessage="No query parameters yet. Add one here or type a full URL with a query string."
              keyPlaceholder="parameter"
              valuePlaceholder="value"
            />
          </div>
        )}

        {activeTab === 'headers' && (
          <div className="h-full overflow-auto p-4">
            <p className="mb-3 max-w-2xl text-[11px] leading-relaxed text-text-muted">
              Headers are sent in order. Duplicate names are allowed, for example multiple
              <span className="font-mono"> Accept</span> headers.
            </p>
            <KeyValueEditor
              rows={headers}
              onChange={setHeaders}
              ariaLabel="Request header"
              addLabel="Add header"
              emptyMessage="No request headers yet. Add a header to override the default content type."
              keyPlaceholder="Header-Name"
              valuePlaceholder="value"
            />
          </div>
        )}

        {activeTab === 'auth' && (
          <div className="h-full overflow-auto p-4">
            <AuthEditor />
          </div>
        )}

        {activeTab === 'body' && <BodyEditor />}
      </div>

      {previewOpen && <TemplatePreviewDialog onClose={() => setPreviewOpen(false)} />}
      {snippetOpen && <SnippetDialog onClose={() => setSnippetOpen(false)} />}
      {loadTestOpen && <LoadTestDialog onClose={() => setLoadTestOpen(false)} />}
    </section>
  )
}
