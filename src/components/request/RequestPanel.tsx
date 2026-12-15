import { useState } from 'react'
import { Code2, Eye, Gauge, Globe, LoaderCircle, Send, Square } from 'lucide-react'
import { useSaveRequest } from '@/hooks/useSaveRequest'
import { useSendRequest } from '@/hooks/useSendRequest'
import { buildUrl } from '@/lib/urlQuery'
import { useRequestStore } from '@/stores/requestStore'
import { useTabsStore } from '@/stores/tabsStore'
import { AuthEditor } from './AuthEditor'
import { BodyEditor } from './BodyEditor'
import { ExternalChangeBanner } from './ExternalChangeBanner'
import { KeyValueEditor } from './KeyValueEditor'
import { LoadTestDialog } from './LoadTestDialog'
import { MethodSelect } from './MethodSelect'
import { SnippetDialog } from './SnippetDialog'
import { TemplatePreviewDialog } from './TemplatePreviewDialog'

const REQUEST_TABS = [
  { id: 'params', label: 'Params' },
  { id: 'headers', label: 'Headers' },
  { id: 'auth', label: 'Auth' },
  { id: 'body', label: 'Body' },
] as const

type RequestTabId = (typeof REQUEST_TABS)[number]['id']

export function RequestPanel() {
  const method = useRequestStore((state) => state.draft.method)
  const baseUrl = useRequestStore((state) => state.draft.url)
  const params = useRequestStore((state) => state.draft.params)
  const headers = useRequestStore((state) => state.draft.headers)
  const sending = useRequestStore((state) => state.sending)
  const setMethod = useRequestStore((state) => state.setMethod)
  const setUrl = useRequestStore((state) => state.setUrl)
  const setParams = useRequestStore((state) => state.setParams)
  const setHeaders = useRequestStore((state) => state.setHeaders)
  const { send, cancel } = useSendRequest()
  const { saveTab, reloadTab } = useSaveRequest()
  const fileTab = useTabsStore(
    (state) => state.tabs.find((tab) => tab.id === state.activeTabId) ?? null,
  )

  const [activeTab, setActiveTab] = useState<RequestTabId>('params')
  const [urlFocused, setUrlFocused] = useState(false)
  const [urlInput, setUrlInput] = useState('')
  const [previewOpen, setPreviewOpen] = useState(false)
  const [snippetOpen, setSnippetOpen] = useState(false)
  const [loadTestOpen, setLoadTestOpen] = useState(false)

  const displayUrl = buildUrl(baseUrl, params)
  const shownUrl = urlFocused ? urlInput : displayUrl

  function handleUrlChange(value: string): void {
    setUrlInput(value)
    setUrl(value)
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

      <div className="flex shrink-0 items-center gap-2 border-b border-border-subtle bg-surface-1 px-3 py-2.5">
        <MethodSelect value={method} onChange={setMethod} disabled={sending} />

        <div className="relative min-w-0 flex-1">
          <Globe
            className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-text-muted"
            aria-hidden="true"
          />
          <input
            type="text"
            value={shownUrl}
            onChange={(event) => handleUrlChange(event.target.value)}
            onFocus={() => {
              setUrlFocused(true)
              setUrlInput(displayUrl)
            }}
            onBlur={() => setUrlFocused(false)}
            aria-label="Request URL"
            placeholder="https://api.example.com/users?page=1"
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            disabled={sending}
            className="h-9 w-full rounded-md border border-border-subtle bg-surface-0 pl-9 pr-3 font-mono text-xs text-text-primary placeholder:text-text-muted/60 focus:border-accent focus:outline-none disabled:opacity-60"
          />
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setPreviewOpen(true)}
            aria-label="Preview resolved request"
            title="Preview resolved request"
            className="grid size-9 place-items-center rounded-md border border-border-subtle bg-surface-2 text-text-muted transition-colors hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <Eye className="size-3.5" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => setSnippetOpen(true)}
            aria-label="Generate code snippet"
            title="Generate code snippet"
            className="grid size-9 place-items-center rounded-md border border-border-subtle bg-surface-2 text-text-muted transition-colors hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <Code2 className="size-3.5" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => setLoadTestOpen(true)}
            aria-label="Run load test"
            title="Run load test"
            className="grid size-9 place-items-center rounded-md border border-border-subtle bg-surface-2 text-text-muted transition-colors hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <Gauge className="size-3.5" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => void send()}
            disabled={sending}
            title="Send request (Ctrl+Enter)"
            className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md bg-accent px-3.5 text-xs font-semibold text-surface-0 transition-colors hover:bg-accent/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50"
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
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-status-danger/40 bg-status-danger/10 px-3 text-xs font-semibold text-status-danger transition-colors hover:bg-status-danger/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-status-danger"
            >
              <Square className="size-3" aria-hidden="true" />
              Cancel
            </button>
          )}
        </div>
      </div>

      <div
        role="tablist"
        aria-label="Request sections"
        className="flex h-9 shrink-0 items-stretch gap-1 border-b border-border-subtle bg-surface-1/50 px-2"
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
              className={`relative px-2.5 text-[11px] font-medium uppercase tracking-wide transition-colors after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:rounded-t ${
                isActive
                  ? 'text-text-primary after:bg-accent'
                  : 'text-text-muted hover:text-text-primary'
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
            <p className="mb-3 text-[11px] text-text-muted">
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
            <p className="mb-3 text-[11px] text-text-muted">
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
