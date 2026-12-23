import { useState } from 'react'
import { Eye, EyeOff, KeyRound } from 'lucide-react'
import type { AuthConfig } from '@/types'
import { useRequestStore } from '@/stores/requestStore'
import { inputClassName, labelClassName } from '@/components/ui/formStyles'
import { TemplateVariableInput } from './TemplateVariableInput'

const selectClassName =
  'h-8 w-full rounded-md border border-border-subtle bg-surface-0 px-2.5 text-xs text-text-primary transition-colors hover:border-text-muted/35 focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/20'

export function AuthEditor() {
  const auth: AuthConfig = useRequestStore((state) => state.draft.auth)
  const setAuth = useRequestStore((state) => state.setAuth)
  const [revealSecret, setRevealSecret] = useState(false)

  function handleTypeChange(value: string): void {
    if (value === 'none') {
      setAuth({ type: 'none' })
      return
    }

    if (value === 'bearer') {
      setAuth({ type: 'bearer', token: auth.type === 'bearer' ? auth.token : '' })
      return
    }

    if (value === 'basic') {
      setAuth({
        type: 'basic',
        username: auth.type === 'basic' ? auth.username : '',
        password: auth.type === 'basic' ? auth.password : '',
      })
      return
    }

    if (value === 'apiKey') {
      setAuth(auth.type === 'apiKey' ? auth : { type: 'apiKey', key: '', value: '', in: 'header' })
    }
  }

  function updateApiKey(
    patch: Partial<{ key: string; value: string; in: 'header' | 'query' }>,
  ): void {
    if (auth.type !== 'apiKey') {
      return
    }

    setAuth({ ...auth, ...patch })
  }

  return (
    <div className="flex max-w-xl flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <label htmlFor="auth-type" className={labelClassName}>
          Auth type
        </label>
        <select
          id="auth-type"
          value={auth.type}
          onChange={(event) => handleTypeChange(event.target.value)}
          className={selectClassName}
        >
          <option value="none">No auth</option>
          <option value="bearer">Bearer token</option>
          <option value="basic">Basic auth</option>
          <option value="apiKey">API key</option>
        </select>
        <p className="text-[11px] text-text-muted">
          Saved request files keep credentials. Put shared tokens in environment secret files.
        </p>
      </div>

      {auth.type === 'none' && (
        <div className="flex items-start gap-3 rounded-lg border border-dashed border-border-subtle bg-surface-1/40 p-3">
          <KeyRound className="mt-0.5 size-4 shrink-0 text-text-muted" aria-hidden="true" />
          <div>
            <p className="text-xs font-medium text-text-primary">No authorization</p>
            <p className="mt-0.5 text-[11px] text-text-muted">
              Choose bearer, basic or API key auth to attach credentials to this request.
            </p>
          </div>
        </div>
      )}

      {auth.type === 'bearer' && (
        <div className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-surface-1/40 p-3">
          <SecretField
            id="auth-token"
            label="Token"
            value={auth.token}
            onChange={(token) => setAuth({ type: 'bearer', token })}
            revealed={revealSecret}
            onToggleReveal={() => setRevealSecret((current) => !current)}
          />
        </div>
      )}

      {auth.type === 'basic' && (
        <div className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-surface-1/40 p-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="auth-username" className={labelClassName}>
              Username
            </label>
            <TemplateVariableInput
              id="auth-username"
              type="text"
              value={auth.username}
              onValueChange={(username) =>
                setAuth({ type: 'basic', username, password: auth.password })
              }
              className={inputClassName}
              autoComplete="off"
              spellCheck={false}
            />
          </div>

          <SecretField
            id="auth-password"
            label="Password"
            value={auth.password}
            onChange={(password) => setAuth({ type: 'basic', username: auth.username, password })}
            revealed={revealSecret}
            onToggleReveal={() => setRevealSecret((current) => !current)}
          />
        </div>
      )}

      {auth.type === 'apiKey' && (
        <div className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-surface-1/40 p-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="auth-api-key-name" className={labelClassName}>
              API key name
            </label>
            <TemplateVariableInput
              id="auth-api-key-name"
              type="text"
              value={auth.key}
              onValueChange={(key) => updateApiKey({ key })}
              className={inputClassName}
              placeholder="X-API-Key"
              autoComplete="off"
              spellCheck={false}
            />
          </div>

          <SecretField
            id="auth-api-key-value"
            label="API key value"
            value={auth.value}
            onChange={(value) => updateApiKey({ value })}
            revealed={revealSecret}
            onToggleReveal={() => setRevealSecret((current) => !current)}
          />

          <div className="flex flex-col gap-1.5">
            <label htmlFor="auth-api-key-location" className={labelClassName}>
              API key location
            </label>
            <select
              id="auth-api-key-location"
              value={auth.in}
              onChange={(event) =>
                updateApiKey({ in: event.target.value === 'query' ? 'query' : 'header' })
              }
              className={selectClassName}
            >
              <option value="header">Header</option>
              <option value="query">Query parameter</option>
            </select>
          </div>

          <p className="text-[11px] leading-relaxed text-text-muted">
            API key values can use {'{{variables}}'}; environment secrets are not written into the
            request file.
          </p>
        </div>
      )}
    </div>
  )
}

interface SecretFieldProps {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  revealed: boolean
  onToggleReveal: () => void
}

function SecretField({ id, label, value, onChange, revealed, onToggleReveal }: SecretFieldProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className={labelClassName}>
        {label}
      </label>
      <div className="relative">
        <TemplateVariableInput
          id={id}
          type={revealed ? 'text' : 'password'}
          value={value}
          onValueChange={onChange}
          className={`${inputClassName} pr-9`}
          autoComplete="off"
          spellCheck={false}
        />
        <button
          type="button"
          onClick={onToggleReveal}
          aria-label={revealed ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
          className="absolute right-1 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-md text-text-muted transition-colors hover:bg-surface-2 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          {revealed ? (
            <EyeOff className="size-3.5" aria-hidden="true" />
          ) : (
            <Eye className="size-3.5" aria-hidden="true" />
          )}
        </button>
      </div>
    </div>
  )
}
