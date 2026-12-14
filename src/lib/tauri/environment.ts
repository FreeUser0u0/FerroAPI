import type {
  EnvironmentList,
  EnvironmentValue,
  LoadedEnvironment,
  RequestFile,
  TemplateResult,
} from '@/types'
import { invokeCommand } from './client'

export function listEnvironments(): Promise<EnvironmentList> {
  return invokeCommand<EnvironmentList>('environment_list')
}

export function loadEnvironment(name: string): Promise<LoadedEnvironment> {
  return invokeCommand<LoadedEnvironment>('environment_load', { name })
}

export function createEnvironment(name: string): Promise<LoadedEnvironment> {
  return invokeCommand<LoadedEnvironment>('environment_create', { name })
}

export function saveEnvironment(
  name: string,
  values: EnvironmentValue[],
  secrets: EnvironmentValue[],
  baseHash: string,
  secretBaseHash: string | null,
  force: boolean,
): Promise<LoadedEnvironment> {
  return invokeCommand<LoadedEnvironment>('environment_save', {
    name,
    values,
    secrets,
    baseHash,
    secretBaseHash,
    force,
  })
}

export function deleteEnvironment(name: string): Promise<void> {
  return invokeCommand<void>('environment_delete', { name })
}

export function activateEnvironment(name: string | null): Promise<string | null> {
  return invokeCommand<string | null>('environment_activate', { name })
}

export function resolveTemplate(
  request: RequestFile,
  environment?: string,
): Promise<TemplateResult> {
  return invokeCommand<TemplateResult>('template_resolve', {
    input: {
      request,
      ...(environment !== undefined ? { environment } : {}),
    },
  })
}
