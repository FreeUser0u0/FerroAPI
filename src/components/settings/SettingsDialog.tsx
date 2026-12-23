import { useEffect, useId, useRef, useState } from 'react'
import { LoaderCircle, RotateCcw, Save, X } from 'lucide-react'
import { DEFAULT_SETTINGS, type AppSettings, type MockHost, type ThemeId } from '@/types'
import { useSettingsStore } from '@/stores/settingsStore'
import { useThemeStore } from '@/stores/themeStore'
import { useDialogFocus } from '@/hooks/useDialogFocus'
import { useModalGuard } from '@/hooks/useModalGuard'
import { Modal } from '@/components/ui/Modal'
import { inputClassName, labelClassName } from '@/components/ui/formStyles'
import { ThemePicker } from '@/components/settings/ThemePicker'

interface SettingsDialogProps {
  onClose: () => void
}

const focusRingClassName =
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent'
const fieldClassName = `${inputClassName} ${focusRingClassName}`

function validateDraft(settings: AppSettings): string | null {
  if (settings.mockHost !== '127.0.0.1' && settings.mockHost !== '0.0.0.0') {
    return 'Mock host must be 127.0.0.1 or 0.0.0.0.'
  }
  if (
    !Number.isInteger(settings.mockPort) ||
    settings.mockPort < 1024 ||
    settings.mockPort > 65535
  ) {
    return 'Mock port must be between 1024 and 65535.'
  }
  if (
    !Number.isInteger(settings.loadTestRequests) ||
    settings.loadTestRequests < 1 ||
    settings.loadTestRequests > 100000
  ) {
    return 'Load test requests must be between 1 and 100000.'
  }
  if (
    !Number.isInteger(settings.loadTestConcurrency) ||
    settings.loadTestConcurrency < 1 ||
    settings.loadTestConcurrency > 100 ||
    settings.loadTestConcurrency > settings.loadTestRequests
  ) {
    return 'Concurrency must be between 1 and 100 and cannot exceed the request count.'
  }
  if (
    !Number.isInteger(settings.loadTestTimeoutMs) ||
    settings.loadTestTimeoutMs < 1 ||
    settings.loadTestTimeoutMs > 600000
  ) {
    return 'Load test timeout must be between 1 and 600000 ms.'
  }
  return null
}

export function SettingsDialog({ onClose }: SettingsDialogProps) {
  const titleId = useId()
  const containerRef = useRef<HTMLDivElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  useModalGuard(true)
  useDialogFocus(containerRef, true, { initialFocusRef: closeButtonRef })

  const settings = useSettingsStore((state) => state.settings)
  const saving = useSettingsStore((state) => state.saving)
  const load = useSettingsStore((state) => state.load)
  const save = useSettingsStore((state) => state.save)
  const previewTheme = useThemeStore((state) => state.setTheme)

  const [draft, setDraft] = useState<AppSettings | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    void load()
  }, [load])

  const settingsValue = draft ?? settings
  const invalid = validateDraft(settingsValue)

  function update(patch: Partial<AppSettings>): void {
    setDraft({ ...settingsValue, ...patch })
    setError(null)
  }

  function updateTheme(theme: ThemeId): void {
    update({ theme })
    previewTheme(theme)
  }

  function restoreDefaults(): void {
    setDraft({ ...DEFAULT_SETTINGS })
    setError(null)
    previewTheme(DEFAULT_SETTINGS.theme)
  }

  function dismiss(): void {
    previewTheme(useSettingsStore.getState().settings.theme)
    onClose()
  }

  async function handleSave(): Promise<void> {
    if (invalid) {
      setError(invalid)
      return
    }
    const succeeded = await save(settingsValue)
    if (succeeded) {
      onClose()
    }
  }

  return (
    <Modal open labelledBy={titleId} onClose={dismiss} size="lg">
      <div
        ref={containerRef}
        tabIndex={-1}
        className="flex max-h-[calc(100vh-2rem)] flex-col focus:outline-none"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-5 py-3">
          <div>
            <h2 id={titleId} className="text-sm font-semibold text-text-primary">
              Settings
            </h2>
            <p className="mt-0.5 text-[11px] text-text-muted">
              Machine-local preferences, stored outside the repository.
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={dismiss}
            aria-label="Close settings"
            className="grid size-7 place-items-center rounded text-text-muted hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4">
          <section>
            <h3 className={`${labelClassName} mb-2`}>Theme</h3>
            <ThemePicker value={settingsValue.theme} onChange={updateTheme} />
            <p className="mt-1.5 text-[10px] text-text-muted">
              Selecting a theme previews it right away. Save to keep it; Cancel or Escape restores
              the saved theme.
            </p>
          </section>

          <section>
            <h3 className={`${labelClassName} mb-2`}>Mock server</h3>
            <div className="grid grid-cols-2 gap-3">
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-text-muted">Bind address</span>
                <select
                  aria-label="Mock bind address"
                  value={settingsValue.mockHost}
                  onChange={(event) => update({ mockHost: event.target.value as MockHost })}
                  className={fieldClassName}
                >
                  <option value="127.0.0.1">127.0.0.1 (loopback only)</option>
                  <option value="0.0.0.0">0.0.0.0 (all interfaces)</option>
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-text-muted">Port</span>
                <input
                  aria-label="Mock port"
                  type="number"
                  min={1024}
                  max={65535}
                  value={settingsValue.mockPort}
                  onChange={(event) =>
                    update({ mockPort: Math.round(Number(event.target.value) || 0) })
                  }
                  className={fieldClassName}
                />
              </label>
            </div>
            <p className="mt-1.5 text-[10px] text-text-muted">
              Changes apply the next time the mock server starts. A running server keeps its current
              address.
            </p>
          </section>

          <section>
            <h3 className={`${labelClassName} mb-2`}>Load test defaults</h3>
            <div className="grid grid-cols-3 gap-3">
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-text-muted">Requests</span>
                <input
                  aria-label="Default load test requests"
                  type="number"
                  min={1}
                  max={100000}
                  value={settingsValue.loadTestRequests}
                  onChange={(event) =>
                    update({ loadTestRequests: Math.round(Number(event.target.value) || 0) })
                  }
                  className={fieldClassName}
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-text-muted">Concurrency</span>
                <input
                  aria-label="Default load test concurrency"
                  type="number"
                  min={1}
                  max={100}
                  value={settingsValue.loadTestConcurrency}
                  onChange={(event) =>
                    update({ loadTestConcurrency: Math.round(Number(event.target.value) || 0) })
                  }
                  className={fieldClassName}
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-text-muted">Timeout (ms)</span>
                <input
                  aria-label="Default load test timeout"
                  type="number"
                  min={1}
                  max={600000}
                  value={settingsValue.loadTestTimeoutMs}
                  onChange={(event) =>
                    update({ loadTestTimeoutMs: Math.round(Number(event.target.value) || 0) })
                  }
                  className={fieldClassName}
                />
              </label>
            </div>
            <p className="mt-1.5 text-[10px] text-text-muted">
              These values prefill the load-test dialog. Each run can override them.
            </p>
          </section>

          {(error ?? invalid) && (
            <p role="alert" className="text-[11px] text-status-danger">
              {error ?? invalid}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border-subtle px-5 py-3">
          <button
            type="button"
            onClick={restoreDefaults}
            className={`inline-flex h-8 items-center gap-1.5 rounded border border-border-subtle bg-surface-2 px-2.5 text-[11px] text-text-muted hover:text-text-primary ${focusRingClassName}`}
          >
            <RotateCcw className="size-3" aria-hidden="true" />
            Restore defaults
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={dismiss}
              className={`h-8 rounded border border-border-subtle bg-surface-2 px-3 text-xs font-medium text-text-primary hover:bg-surface-2/70 ${focusRingClassName}`}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || invalid !== null}
              onClick={() => void handleSave()}
              className="inline-flex h-8 items-center gap-1.5 rounded bg-accent px-3 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
            >
              {saving ? (
                <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Save className="size-3.5" aria-hidden="true" />
              )}
              Save settings
            </button>
          </div>
        </div>
      </div>
    </Modal>
  )
}
