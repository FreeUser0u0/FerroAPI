import type { AppSettings } from '@/types'
import { invokeCommand } from './client'

export function getSettings(): Promise<AppSettings> {
  return invokeCommand<AppSettings>('settings_get')
}

export function saveSettings(settings: AppSettings): Promise<AppSettings> {
  return invokeCommand<AppSettings>('settings_save', { settings })
}
