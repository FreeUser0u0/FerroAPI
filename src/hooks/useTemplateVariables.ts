import { useCallback, useEffect, useRef, useState } from 'react'
import type { CompletionVariable } from '@/lib/templateVariables'
import { loadCompletionVariables } from '@/lib/templateVariables'
import { useEnvironmentStore } from '@/stores/environmentStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'

export interface TemplateVariablesController {
  variables: CompletionVariable[]
  loading: boolean
  error: string | null
  /** Loads variables for the current workspace and environment, at most once per key. */
  ensure: () => void
}

const NO_VARIABLES: CompletionVariable[] = []

interface LoadedVariables {
  key: string
  variables: CompletionVariable[]
}

interface VariablesFailure {
  key: string
  message: string
}

/**
 * Lazy environment-variable source for `{{` completion. Nothing is fetched
 * until a completion popover opens, so the normal request flow keeps its
 * existing IPC traffic.
 */
export function useTemplateVariables(): TemplateVariablesController {
  const root = useWorkspaceStore((state) => state.info?.root ?? null)
  const active = useEnvironmentStore((state) => state.active)
  const defaultEnvironment = useEnvironmentStore((state) => state.defaultEnvironment)

  const [loaded, setLoaded] = useState<LoadedVariables | null>(null)
  const [failure, setFailure] = useState<VariablesFailure | null>(null)
  const [pendingKey, setPendingKey] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const loadingKeyRef = useRef<string | null>(null)
  const requestIdRef = useRef(0)
  const key = `${root ?? ''}\u0000${active ?? ''}\u0000${defaultEnvironment ?? ''}`

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const ensure = useCallback(() => {
    if (!root || loadingKeyRef.current === key || loaded?.key === key) {
      return
    }

    const requestId = ++requestIdRef.current
    loadingKeyRef.current = key
    setPendingKey(key)
    setFailure((current) => (current?.key === key ? null : current))

    void loadCompletionVariables(root, active, defaultEnvironment).then((result) => {
      if (requestIdRef.current !== requestId) {
        return
      }

      loadingKeyRef.current = null
      if (!mountedRef.current) {
        return
      }

      setPendingKey((current) => (current === key ? null : current))
      if (result.error) {
        setFailure({ key, message: result.error })
        return
      }

      setFailure((current) => (current?.key === key ? null : current))
      setLoaded({ key, variables: result.variables })
    })
  }, [active, defaultEnvironment, key, loaded?.key, root])

  // State is tagged with the key it was loaded for, so switching workspaces or
  // environments never shows variables from the previous key.
  return {
    variables: loaded?.key === key ? loaded.variables : NO_VARIABLES,
    loading: pendingKey === key,
    error: failure?.key === key ? failure.message : null,
    ensure,
  }
}
