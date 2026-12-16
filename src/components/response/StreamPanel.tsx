import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Eraser,
  LoaderCircle,
  PlugZap,
  Radio,
  RefreshCw,
  Square,
} from 'lucide-react'
import { formatBytes } from '@/lib/format'
import { useRequestStore } from '@/stores/requestStore'
import {
  connectStream,
  disconnectStream,
  reconnectStream,
  sendStreamMessage,
  setStreamAutoReconnect,
} from '@/stores/streamController'
import { MAX_STREAM_EVENTS, useStreamStore, type StreamLogEntry } from '@/stores/streamStore'
import { useTabsStore } from '@/stores/tabsStore'

const STATUS_LABELS = {
  connecting: 'Connecting',
  open: 'Open',
  reconnecting: 'Reconnecting',
  closed: 'Closed',
  error: 'Error',
} as const

const STATUS_CLASSES = {
  connecting: 'border-accent/40 bg-accent/10 text-accent',
  open: 'border-status-success/40 bg-status-success/10 text-status-success',
  reconnecting: 'border-status-warning/40 bg-status-warning/10 text-status-warning',
  closed: 'border-border-subtle bg-surface-2 text-text-muted',
  error: 'border-status-danger/40 bg-status-danger/10 text-status-danger',
} as const

const OPEN_STATUSES = new Set(['connecting', 'open', 'reconnecting'])

function formatClock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour12: false })
}

export function StreamPanel() {
  const activeTabId = useTabsStore((state) => state.activeTabId)
  const transport = useRequestStore((state) => state.draft.transport ?? 'http')
  const connection = useStreamStore((state) => state.byTab[activeTabId] ?? null)
  const clearMessages = useStreamStore((state) => state.clearMessages)

  const [message, setMessage] = useState('')
  const [messageKind, setMessageKind] = useState<'text' | 'binary'>('text')
  const [sending, setSending] = useState(false)

  const logRef = useRef<HTMLDivElement | null>(null)
  const lastMessageId = connection?.messages.at(-1)?.id ?? 0

  useEffect(() => {
    const element = logRef.current
    if (element) {
      element.scrollTop = element.scrollHeight
    }
  }, [lastMessageId, activeTabId])

  const kind = connection?.kind ?? (transport === 'websocket' ? 'websocket' : 'sse')
  const isOpen = connection?.status === 'open'

  async function handleSend(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()

    const data = message.trim()
    if (data === '' || sending) {
      return
    }

    setSending(true)
    try {
      const sent = await sendStreamMessage(data, messageKind)
      if (sent) {
        setMessage('')
      }
    } finally {
      setSending(false)
    }
  }

  return (
    <section
      className="flex h-full min-h-0 flex-col bg-surface-1/30"
      aria-label="Live connection viewer"
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-surface-1 px-3">
        <div className="flex min-w-0 items-center gap-2 text-text-muted">
          <Radio className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="text-[11px] font-semibold uppercase tracking-[0.14em]">Live stream</span>
          <span className="rounded border border-border-subtle bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] uppercase text-text-muted">
            {kind === 'websocket' ? 'WebSocket' : 'SSE'}
          </span>
        </div>

        {connection && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => void reconnectStream()}
              disabled={connection.status === 'connecting'}
              className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary disabled:opacity-40"
            >
              <RefreshCw className="size-3" aria-hidden="true" />
              Reconnect
            </button>
            <button
              type="button"
              onClick={() => void disconnectStream()}
              disabled={!OPEN_STATUSES.has(connection.status)}
              className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium text-text-muted transition-colors hover:bg-status-danger/10 hover:text-status-danger disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Square className="size-3" aria-hidden="true" />
              Disconnect
            </button>
          </div>
        )}
      </div>

      {!connection && (
        <div className="flex h-full items-center justify-center p-6 text-center">
          <div className="flex flex-col items-center gap-3">
            <div className="grid size-10 place-items-center rounded-lg border border-border-subtle bg-surface-1">
              <PlugZap className="size-4 text-text-muted" aria-hidden="true" />
            </div>
            <div>
              <p className="text-xs font-medium text-text-primary">No live connection</p>
              <p className="mt-1 max-w-sm text-[11px] text-text-muted">
                Enter a {kind === 'websocket' ? 'WebSocket (ws:// or wss://)' : 'SSE'} URL and press
                Connect. Messages appear here as they arrive.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void connectStream()}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-semibold text-surface-0 transition-colors hover:bg-accent/90"
            >
              <PlugZap className="size-3.5" aria-hidden="true" />
              Connect
            </button>
          </div>
        </div>
      )}

      {connection && (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border-subtle px-3 py-2 text-[11px]">
            <span
              className={`inline-flex items-center gap-1.5 rounded border px-1.5 py-0.5 font-medium ${STATUS_CLASSES[connection.status]}`}
            >
              {connection.status === 'connecting' && (
                <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
              )}
              {STATUS_LABELS[connection.status]}
              {connection.attempt ? ` · attempt ${connection.attempt}` : ''}
            </span>

            {connection.opened && (
              <span className="text-text-muted">
                HTTP {connection.opened.status ?? '—'}
                {connection.opened.statusText ? ` ${connection.opened.statusText}` : ''}
              </span>
            )}

            <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-text-muted">
              {connection.url || connection.opened?.url || 'Waiting for the URL…'}
            </span>

            {kind === 'sse' && (
              <label className="inline-flex shrink-0 items-center gap-1.5 text-text-muted">
                <input
                  type="checkbox"
                  checked={connection.autoReconnect}
                  onChange={(event) =>
                    void setStreamAutoReconnect(activeTabId, event.target.checked)
                  }
                  className="size-3 accent-[var(--color-accent)]"
                />
                Auto-reconnect
              </label>
            )}
          </div>

          {connection.error && (
            <p
              role="alert"
              className="shrink-0 border-b border-status-danger/30 bg-status-danger/10 px-3 py-1.5 text-[11px] text-status-danger"
            >
              {connection.error}
            </p>
          )}

          {connection.kind === 'websocket' && (
            <form
              onSubmit={(event) => void handleSend(event)}
              className="flex shrink-0 flex-col gap-2 border-b border-border-subtle px-3 py-2"
            >
              <div className="flex items-center gap-2">
                <select
                  aria-label="Outgoing message kind"
                  value={messageKind}
                  onChange={(event) => setMessageKind(event.target.value as 'text' | 'binary')}
                  className="h-8 shrink-0 rounded-md border border-border-subtle bg-surface-0 px-2 text-[11px] text-text-primary focus:border-accent focus:outline-none"
                >
                  <option value="text">Text</option>
                  <option value="binary">Binary (base64)</option>
                </select>
                <input
                  type="text"
                  value={message}
                  onChange={(event) => setMessage(event.target.value)}
                  aria-label="WebSocket message"
                  placeholder={
                    messageKind === 'text' ? 'Message to send…' : 'Base64 encoded bytes…'
                  }
                  disabled={!isOpen}
                  spellCheck={false}
                  autoComplete="off"
                  className="h-8 min-w-0 flex-1 rounded-md border border-border-subtle bg-surface-0 px-2 font-mono text-xs text-text-primary placeholder:text-text-muted/60 focus:border-accent focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                />
                <button
                  type="submit"
                  disabled={!isOpen || sending || message.trim() === ''}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-semibold text-surface-0 transition-colors hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {sending ? (
                    <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <ArrowUp className="size-3.5" aria-hidden="true" />
                  )}
                  Send
                </button>
              </div>
              {!isOpen && (
                <p className="text-[10px] text-text-muted">
                  Messages can be sent once the connection is open.
                </p>
              )}
            </form>
          )}

          <div className="flex shrink-0 items-center justify-between border-b border-border-subtle bg-surface-1/40 px-3 py-1.5">
            <span className="text-[11px] font-medium text-text-muted">
              Messages
              <span className="ml-1.5 font-mono text-[10px]">{connection.messages.length}</span>
            </span>
            {connection.messages.length > 0 && (
              <button
                type="button"
                onClick={() => clearMessages(activeTabId)}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary"
              >
                <Eraser className="size-3" aria-hidden="true" />
                Clear
              </button>
            )}
          </div>

          <div ref={logRef} className="min-h-0 flex-1 overflow-auto px-3 py-2" aria-live="polite">
            {connection.droppedMessages > 0 && (
              <p className="mb-2 text-[10px] text-text-muted">
                {connection.droppedMessages} older message
                {connection.droppedMessages === 1 ? ' was' : 's were'} removed from this view (limit{' '}
                {MAX_STREAM_EVENTS}).
              </p>
            )}

            {connection.messages.length === 0 && (
              <p className="py-6 text-center text-[11px] text-text-muted">
                {connection.status === 'open'
                  ? 'Connected. Waiting for messages…'
                  : 'Messages will appear here as the connection opens.'}
              </p>
            )}

            <ol className="flex flex-col gap-1.5">
              {connection.messages.map((entry) => (
                <MessageRow key={entry.id} entry={entry} />
              ))}
            </ol>
          </div>
        </>
      )}
    </section>
  )
}

function MessageRow({ entry }: { entry: StreamLogEntry }) {
  const isIncoming = entry.direction === 'in'

  return (
    <li className="rounded-md border border-border-subtle bg-surface-0/60 px-2 py-1.5">
      <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-text-muted">
        <span
          className={`inline-flex items-center gap-1 rounded px-1 py-0.5 font-semibold ${
            isIncoming ? 'bg-status-success/10 text-status-success' : 'bg-accent/15 text-accent'
          }`}
        >
          {isIncoming ? (
            <ArrowDown className="size-2.5" aria-hidden="true" />
          ) : (
            <ArrowUp className="size-2.5" aria-hidden="true" />
          )}
          {isIncoming ? 'IN' : 'OUT'}
        </span>
        <span className="font-mono">{entry.kind}</span>
        <span>{formatBytes(entry.bytes)}</span>
        {entry.event && <span className="font-mono">event: {entry.event}</span>}
        {entry.eventId && <span className="font-mono">id: {entry.eventId}</span>}
        {entry.retry !== undefined && <span className="font-mono">retry: {entry.retry}ms</span>}
        <span className="ml-auto font-mono">{formatClock(entry.at)}</span>
      </div>

      <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-text-primary">
        {entry.data}
      </pre>

      {entry.truncated && (
        <p className="mt-1 text-[10px] text-status-warning">
          Preview clipped to {formatBytes(entry.bytes)} message.
        </p>
      )}
      {entry.kind === 'binary' && (
        <p className="mt-1 text-[10px] text-text-muted">Shown as base64.</p>
      )}
    </li>
  )
}
