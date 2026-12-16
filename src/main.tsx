import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import { useSettingsStore } from './stores/settingsStore'
import { useThemeStore } from './stores/themeStore'
import { useWorkspaceStore } from './stores/workspaceStore'
import { DEFAULT_THEME } from './types'

useThemeStore.getState().setTheme(DEFAULT_THEME)
void useWorkspaceStore.getState().restore()

const root = document.getElementById('root')

if (!root) {
  throw new Error('Root element not found')
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// Load persisted settings at startup so the saved theme is applied to the app.
void useSettingsStore.getState().load()
