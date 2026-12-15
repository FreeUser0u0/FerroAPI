import { useEffect, useId, useRef, useState } from 'react'
import { Gauge, LoaderCircle, Play, Square, X } from 'lucide-react'
import type { LoadTestEvent, LoadTestResult } from '@/types'
import { DEFAULT_SETTINGS } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { cancelLoadTest, startLoadTest } from '@/lib/tauri/loadtest'
import { useRequestStore } from '@/stores/requestStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useModalGuard } from '@/hooks/useModalGuard'
import { Modal } from '@/components/ui/Modal'
import { inputClassName, labelClassName } from '@/components/ui/formStyles'
import { formatBytes, formatDuration, statusTone } from '@/lib/format'
import { statusDotClasses } from '@/components/ui/statusStyles'

interface LoadTestDialogProps {
  onClose: () => void
}

interface FormState {
  requests: number
  concurrency: number
  timeoutMs: number
  followRedirects: boolean
}

interface LiveProgress {
  completed: number
  total: number
  inFlight: number
  elapsedMs: number
}

function describeError(error: unknown): string {
  if (error instanceof IpcError) {
    return error.detail
      ? `${error.code}: ${error.message} (${error.detail})`
      : `${error.code}: ${error.message}`
  }

  return error instanceof Error ? error.message : 'Could not start the load test'
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded border border-border-subtle bg-surface-0 px-3 py-2">
      <p className="text-[10px] uppercase tracking-wide text-text-muted">{label}</p>
      <p className="mt-0.5 font-mono text-sm text-text-primary">{value}</p>
    </div>
  )
}

export function LoadTestDialog({ onClose }: LoadTestDialogProps) {
  const titleId = useId()
  useModalGuard(true)

  const draft = useRequestStore((state) => state.draft)
  const settings = useSettingsStore((state) => state.settings)
  const loaded = useSettingsStore((state) => state.loaded)
  const loadSettings = useSettingsStore((state) => state.load)

  const [form, setForm] = useState<FormState>({
    requests: DEFAULT_SETTINGS.loadTestRequests,
    concurrency: DEFAULT_SETTINGS.loadTestConcurrency,
    timeoutMs: DEFAULT_SETTINGS.loadTestTimeoutMs,
    followRedirects: true,
  })
  const [running, setRunning] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [runId, setRunId] = useState<string | null>(null)
  const [progress, setProgress] = useState<LiveProgress | null>(null)
  const [result, setResult] = useState<LoadTestResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const initialized = useRef(false)

  useEffect(() => {
    void loadSettings()
  }, [loadSettings])

  useEffect(() => {
    if (loaded && !initialized.current) {
      initialized.current = true
      setForm((current) => ({
        ...current,
        requests: settings.loadTestRequests,
        concurrency: settings.loadTestConcurrency,
        timeoutMs: settings.loadTestTimeoutMs,
      }))
    }
  }, [loaded, settings])

  const formError =
    form.requests < 1 || form.requests > 100000
      ? 'Requests must be between 1 and 100000.'
      : form.concurrency < 1 || form.concurrency > 100 || form.concurrency > form.requests
        ? 'Concurrency must be between 1 and 100 and cannot exceed the request count.'
        : form.timeoutMs < 1 || form.timeoutMs > 600000
          ? 'Timeout must be between 1 and 600000 ms.'
          : null

  function handleEvent(event: LoadTestEvent): void {
    if (event.type === 'progress') {
      setProgress({
        completed: event.completed,
        total: event.total,
        inFlight: event.inFlight,
        elapsedMs: event.elapsedMs,
      })
      return
    }
    setResult(event.result)
    setProgress({
      completed: event.result.completed,
      total: event.result.total,
      inFlight: 0,
      elapsedMs: event.result.durationMs,
    })
    setRunning(false)
    setCancelling(false)
    setRunId(null)
  }

  async function handleStart(): Promise<void> {
    if (formError || running) {
      return
    }
    setRunning(true)
    setCancelling(false)
    setResult(null)
    setError(null)
    setProgress({ completed: 0, total: form.requests, inFlight: 0, elapsedMs: 0 })

    try {
      const started = await startLoadTest(
        {
          request: draft,
          requests: form.requests,
          concurrency: form.concurrency,
          timeoutMs: form.timeoutMs,
          followRedirects: form.followRedirects,
        },
        handleEvent,
      )
      setRunId(started.runId)
    } catch (startError) {
      setRunning(false)
      setError(describeError(startError))
    }
  }

  async function handleCancel(): Promise<void> {
    if (!runId || cancelling) {
      return
    }
    setCancelling(true)
    try {
      await cancelLoadTest(runId)
    } catch (cancelError) {
      setCancelling(false)
      setError(describeError(cancelError))
    }
  }

  function requestClose(): void {
    if (running) {
      return
    }
    onClose()
  }

  const percent =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.completed / progress.total) * 100))
      : 0
  const p50 = result?.latency.p50Ms

  return (
    <Modal open labelledBy={titleId} size="lg" onClose={requestClose}>
      <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-5 py-3">
        <div>
          <h2
            id={titleId}
            className="flex items-center gap-2 text-sm font-semibold text-text-primary"
          >
            <Gauge className="size-4 text-accent" aria-hidden="true" />
            Load test
          </h2>
          <p className="mt-0.5 text-[11px] text-text-muted">
            Runs the current draft against <span className="font-mono">{draft.method}</span> with
            the active environment.
          </p>
        </div>
        <button
          type="button"
          onClick={requestClose}
          disabled={running}
          aria-label="Close load test"
          title={running ? 'Cancel the run before closing' : 'Close'}
          className="grid size-7 place-items-center rounded text-text-muted hover:bg-surface-2 hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>

      <div className="max-h-[70vh] overflow-auto px-5 py-4">
        <div className="grid grid-cols-4 items-end gap-3">
          <label className="flex flex-col gap-1">
            <span className={labelClassName}>Requests</span>
            <input
              aria-label="Load test requests"
              type="number"
              min={1}
              max={100000}
              value={form.requests}
              disabled={running}
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  requests: Math.round(Number(event.target.value) || 0),
                }))
              }
              className={inputClassName}
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className={labelClassName}>Concurrency</span>
            <input
              aria-label="Load test concurrency"
              type="number"
              min={1}
              max={100}
              value={form.concurrency}
              disabled={running}
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  concurrency: Math.round(Number(event.target.value) || 0),
                }))
              }
              className={inputClassName}
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className={labelClassName}>Timeout (ms)</span>
            <input
              aria-label="Load test timeout"
              type="number"
              min={1}
              max={600000}
              value={form.timeoutMs}
              disabled={running}
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  timeoutMs: Math.round(Number(event.target.value) || 0),
                }))
              }
              className={inputClassName}
            />
          </label>

          <label className="flex h-8 items-center gap-2 text-[11px] text-text-primary">
            <input
              type="checkbox"
              checked={form.followRedirects}
              disabled={running}
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  followRedirects: event.target.checked,
                }))
              }
              className="size-3.5 accent-accent"
            />
            Follow redirects
          </label>
        </div>

        {formError && !running && (
          <p role="alert" className="mt-2 text-[11px] text-status-danger">
            {formError}
          </p>
        )}

        {(running || progress) && (
          <section aria-label="Load test progress" className="mt-4">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-text-muted">
                {progress?.completed ?? 0} / {progress?.total ?? form.requests} completed
                {progress ? ` · ${progress.inFlight} in flight` : ''}
              </span>
              <span className="font-mono text-text-muted">
                {formatDuration(progress?.elapsedMs ?? 0)}
              </span>
            </div>
            <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-surface-2">
              <div
                className={`h-full rounded-full transition-[width] ${
                  result?.cancelled ? 'bg-status-warning' : 'bg-accent'
                }`}
                style={{ width: `${percent}%` }}
              />
            </div>
          </section>
        )}

        {result && (
          <div className="mt-4 flex flex-col gap-3">
            {result.cancelled && (
              <p className="rounded border border-status-warning/40 bg-status-warning/10 px-3 py-1.5 text-[11px] text-status-warning">
                Run cancelled after {result.completed} of {result.total} requests.
              </p>
            )}

            <div className="grid grid-cols-3 gap-2">
              <Stat label="Completed" value={String(result.completed)} />
              <Stat label="Succeeded" value={String(result.succeeded)} />
              <Stat label="Failed" value={String(result.failed)} />
              <Stat label="Requests / s" value={result.requestsPerSecond.toFixed(1)} />
              <Stat label="Duration" value={formatDuration(result.durationMs)} />
              <Stat label="Received" value={formatBytes(result.bytesReceived)} />
            </div>

            <section>
              <h3 className={`${labelClassName} mb-1.5`}>Latency</h3>
              <div className="grid grid-cols-4 gap-2 text-[11px]">
                {(
                  [
                    ['p50', result.latency.p50Ms],
                    ['p90', result.latency.p90Ms],
                    ['p95', result.latency.p95Ms],
                    ['p99', result.latency.p99Ms],
                    ['min', result.latency.minMs],
                    ['max', result.latency.maxMs],
                    ['mean', result.latency.meanMs],
                  ] as const
                ).map(([label, value]) => (
                  <div
                    key={label}
                    className="flex items-center justify-between rounded border border-border-subtle bg-surface-0 px-2 py-1"
                  >
                    <span className="text-text-muted">{label}</span>
                    <span className="font-mono text-text-primary">{formatDuration(value)}</span>
                  </div>
                ))}
              </div>
              {p50 !== undefined && p50 === 0 && result.failed > 0 && (
                <p className="mt-1 text-[10px] text-text-muted">
                  Latency only counts requests that received response headers.
                </p>
              )}
            </section>

            {result.statuses.length > 0 && (
              <section>
                <h3 className={`${labelClassName} mb-1.5`}>Status codes</h3>
                <div className="flex flex-wrap gap-1.5">
                  {result.statuses.map((entry) => (
                    <span
                      key={entry.status}
                      className="inline-flex items-center gap-1.5 rounded-full border border-border-subtle bg-surface-0 px-2 py-0.5 text-[11px]"
                    >
                      <span
                        className={`size-1.5 rounded-full ${statusDotClasses[statusTone(entry.status)]}`}
                        aria-hidden="true"
                      />
                      <span className="font-mono text-text-primary">{entry.status}</span>
                      <span className="text-text-muted">× {entry.count}</span>
                    </span>
                  ))}
                </div>
              </section>
            )}

            {result.errors.length > 0 && (
              <section>
                <h3 className={`${labelClassName} mb-1.5`}>Transport errors</h3>
                <ul className="flex flex-col gap-1">
                  {result.errors.map((entry) => (
                    <li
                      key={`${entry.code}-${entry.message}`}
                      className="flex items-center justify-between rounded border border-status-danger/30 bg-status-danger/5 px-2 py-1 text-[11px]"
                    >
                      <span className="text-status-danger">
                        <span className="font-mono">{entry.code}</span> · {entry.message}
                      </span>
                      <span className="font-mono text-text-muted">× {entry.count}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}

        {error && (
          <p role="alert" className="mt-3 text-[11px] text-status-danger">
            {error}
          </p>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-border-subtle px-5 py-3">
        <p className="text-[10px] text-text-muted">
          Load tests are bounded to 100000 requests and 4 concurrent runs.
        </p>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={requestClose}
            disabled={running}
            className="h-8 rounded border border-border-subtle bg-surface-2 px-3 text-xs font-medium text-text-primary hover:bg-surface-2/70 disabled:opacity-50"
          >
            Close
          </button>

          {running ? (
            <button
              type="button"
              onClick={() => void handleCancel()}
              disabled={cancelling || !runId}
              className="inline-flex h-8 items-center gap-1.5 rounded border border-status-danger/40 bg-status-danger/10 px-3 text-xs font-semibold text-status-danger hover:bg-status-danger/20 disabled:opacity-50"
            >
              {cancelling ? (
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Square className="size-3" aria-hidden="true" />
              )}
              {cancelling ? 'Cancelling…' : 'Cancel run'}
            </button>
          ) : (
            <button
              type="button"
              disabled={formError !== null}
              onClick={() => void handleStart()}
              className="inline-flex h-8 items-center gap-1.5 rounded bg-accent px-3 text-xs font-semibold text-surface-0 hover:bg-accent/90 disabled:opacity-50"
            >
              <Play className="size-3.5" aria-hidden="true" />
              Start load test
            </button>
          )}
        </div>
      </div>
    </Modal>
  )
}
