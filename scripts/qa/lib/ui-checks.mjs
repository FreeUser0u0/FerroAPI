// @ts-check
// Browser UI verification for the real Tauri debug app. The harness starts
// Vite on localhost:1420, launches FerroAPI with WebView2 remote debugging on
// a free port, attaches playwright-cli over CDP and runs focused scenarios at
// 1400x900 and 900x600. App config files are backed up and restored.

import { spawn } from 'node:child_process'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { runCommand } from '../../realworld/lib/exec.mjs'
import { safeJoin, writeJsonFile } from '../../realworld/lib/fs-util.mjs'
import { createWorkspace, writeEnvironment } from '../../realworld/lib/workspace.mjs'
import { createRunRoot, removeRunRoot } from './fs-tree.mjs'
import { COOKIE_SECRET, createQaServer } from './qa-server.mjs'
import { truncate } from './report.mjs'

const UI_SECRET = 'qa-ui-secret-4f7c2e'
const SEED_QUERY_SECRET = 'qa-seed-query-raw-52e1'
const THEME_IDS = [
  'ferro-dark',
  'ferro-light',
  'dracula',
  'nord',
  'tokyo-night',
  'github-dark',
  'github-light',
  'catppuccin-mocha',
]
const THEME_LABELS = [
  'Ferro Dark',
  'Ferro Light',
  'Dracula',
  'Nord',
  'Tokyo Night',
  'GitHub Dark',
  'GitHub Light',
  'Catppuccin Mocha',
]

/**
 * @param {string} root
 */
function appDataDirFor(root) {
  const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(appData, 'dev.ferroapi.desktop')
}

/**
 * @param {string} exe
 * @returns {string}
 */
function exeName(base) {
  return process.platform === 'win32' ? `${base}.exe` : base
}

/**
 * @param {string} repo
 */
function playwrightCliPath(repo) {
  return path.join(repo, 'node_modules', '@playwright', 'cli', 'playwright-cli.js')
}

/**
 * @returns {Promise<number>}
 */
function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('Could not allocate a TCP port')))
        return
      }
      const port = address.port
      server.close(() => resolve(port))
    })
  })
}

/**
 * @param {number} port
 * @returns {Promise<boolean>}
 */
function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    const done = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(600, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

/**
 * @param {() => Promise<boolean>} predicate
 * @param {number} timeoutMs
 * @param {number} [intervalMs]
 */
async function pollUntil(predicate, timeoutMs, intervalMs = 250) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      if (await predicate()) {
        return true
      }
    } catch {
      // Keep polling until the timeout.
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return false
}

/**
 * @param {number} pid
 * @param {string} repo
 */
async function killTree(pid, repo) {
  if (process.platform === 'win32') {
    await runCommand('taskkill', ['/PID', String(pid), '/T', '/F'], { cwd: repo, timeoutMs: 15000 })
  } else {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // Already gone.
    }
  }
}

/**
 * @param {string} line
 */
function forwardSlash(filePath) {
  return filePath.replace(/\\/g, '/')
}

/**
 * @param {string} dir
 * @param {string} name
 * @param {string} body
 */
async function writeScriptFile(dir, name, body) {
  await mkdir(dir, { recursive: true })
  const filePath = path.join(dir, `${name}.js`)
  await writeFile(filePath, `async page => {\n${body}\n}\n`, 'utf8')
  return filePath
}

/**
 * @param {number} ms
 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * @typedef {Object} UiSession
 * @property {(name: string, body: string, timeoutMs?: number) => Promise<any>} run
 * @property {(args: string[], timeoutMs?: number) => Promise<import('../../realworld/lib/exec.mjs').CommandResult>} pw
 * @property {string} runRoot
 * @property {string} scriptsDir
 * @property {string} appdataDir
 * @property {string} workspaceDir
 */

/**
 * @param {{ repo: string, outDir: string, runRoot: string, workspaceDir: string, appdataDir: string, session: any, pw: UiSession['pw'] }} options
 * @returns {UiSession}
 */
function makeSession(options) {
  const scriptsDir = path.join(options.runRoot, 'pw-scripts')
  return {
    runRoot: options.runRoot,
    scriptsDir,
    appdataDir: options.appdataDir,
    workspaceDir: options.workspaceDir,
    pw: options.pw,
    async run(name, body, timeoutMs = 90000) {
      const file = await writeScriptFile(scriptsDir, name, body)
      // --json wraps the tool output as { result: "<text>" }; the script's
      // returned object is JSON-encoded inside that text.
      const result = await options.pw(['run-code', `--filename=${file}`, '--json'], timeoutMs)
      const combined = `${result.stdout}\n${result.stderr}`.trim()
      if (result.timedOut || result.overflow) {
        return {
          ok: false,
          error: `${name}: playwright-cli ${result.timedOut ? 'timed out' : 'overflowed'}`,
          fails: [],
        }
      }
      if (result.error !== null || result.code !== 0) {
        return {
          ok: false,
          error: `${name}: run-code exited ${result.code ?? 'error'}: ${truncate(combined, 2500)}`,
          fails: [],
        }
      }
      const raw = result.stdout.trim()
      let outer
      try {
        outer = JSON.parse(raw)
      } catch {
        return {
          ok: false,
          error: `${name}: could not parse playwright-cli output: ${truncate(raw, 1500)}`,
          fails: [],
        }
      }
      let parsed = outer
      if (typeof outer === 'object' && outer !== null && 'result' in outer) {
        parsed = outer.result
      }
      if (typeof parsed === 'string') {
        try {
          parsed = JSON.parse(parsed)
        } catch {
          return {
            ok: false,
            error: `${name}: could not parse script result: ${truncate(parsed, 1500)}`,
            fails: [],
          }
        }
      }
      if (typeof parsed !== 'object' || parsed === null) {
        return {
          ok: false,
          error: `${name}: unexpected script result: ${truncate(raw, 1500)}`,
          fails: [],
        }
      }
      return parsed
    },
  }
}

// Shared browser-side prelude injected into every scenario script.
const PRELUDE = [
  'const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))',
  'const TIMEOUT = 2500',
  'const fails = []',
  'const checks = []',
  'function check(condition, message) { checks.push(message); if (!condition) fails.push(message); return !!condition }',
  "function equal(actual, expected, message) { const ok = JSON.stringify(actual) === JSON.stringify(expected); if (!ok) fails.push(message + ' (expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual) + ')'); return ok }",
  "async function closeModals() { for (let i = 0; i < 3; i++) { await page.keyboard.press('Escape'); await sleep(90) } }",
  "async function clearToasts() { await page.evaluate(() => { document.querySelectorAll('[data-sonner-toast] [data-close-button]').forEach((button) => button.click()) }); await sleep(300) }",
  "async function waitShell() { await page.locator('[aria-label=\"Request history\"]').waitFor({ state: 'visible', timeout: 10000 }) }",
  "async function waitWorkspace() { await page.getByText('QA UI Workspace', { exact: true }).first().waitFor({ state: 'visible', timeout: 10000 }) }",
  "async function waitStatus(code) { await page.locator('[aria-label^=\"Status ' + code + '\"]').waitFor({ state: 'visible', timeout: 6000 }) }",
  "async function waitSendIdle() { await page.waitForFunction(() => { const buttons = Array.from(document.querySelectorAll('button')); const send = buttons.find((b) => b.textContent.trim() === 'Send'); return send && !send.disabled }, null, { timeout: 8000 }) }",
  'async function selectDev() {',
  '  const selector = \'select[aria-label="Active environment"]\'',
  "  await page.locator(selector).waitFor({ state: 'visible', timeout: 3000 })",
  "  await page.waitForFunction(() => { const s = document.querySelector('select[aria-label=\"Active environment\"]'); return !!s && Array.from(s.options).some((o) => o.value === 'dev') }, null, { timeout: 6000 })",
  "  await page.locator(selector).selectOption('dev')",
  "  await page.waitForFunction(() => document.querySelector('select[aria-label=\"Active environment\"]')?.value === 'dev', null, { timeout: 4000 })",
  '  await sleep(450)',
  '}',
  'async function dialogGone() { await page.waitForFunction(() => document.querySelector(\'[role="dialog"]\') === null, null, { timeout: 3000 }) }',
  'async function alertGone() { await page.waitForFunction(() => document.querySelector(\'[role="alertdialog"]\') === null, null, { timeout: 3000 }) }',
].join('\n')

const LAUNCH_EMPTY_BODY = `
const SHOTS = __SHOTS__
await closeModals()
await page.setViewportSize({ width: 1400, height: 900 })
await page.evaluate(() => { localStorage.removeItem('ferroapi.request-history.v1') })
await page.reload({ waitUntil: 'domcontentloaded' })
await waitShell()
await waitWorkspace()
const tree = await page.locator('[role="treeitem"]').allInnerTexts()
check(tree.some((t) => t.includes('Json')), 'workspace tree lists Json')
const responseText = await page.locator('section[aria-label="Response viewer"]').innerText()
check(responseText.includes('No response yet'), 'response panel shows empty state')
await page.screenshot({ path: SHOTS + '/01-launch-1400x900.png' })

const historyButton = page.locator('button[aria-label="Request history"]')
await historyButton.click()
await page.getByRole('heading', { name: 'Request history' }).waitFor({ state: 'visible', timeout: TIMEOUT })
const historyDialog = page.locator('[role="dialog"]').first()
const historyText = await historyDialog.innerText()
check(historyText.includes('No history yet. Sent requests will appear here.'), 'history empty state text shown')
const clearButton = historyDialog.locator('button', { hasText: 'Clear history' }).first()
check(await clearButton.isDisabled(), 'Clear history is disabled when empty')
check(await page.evaluate(() => { const d = document.querySelector('[role="dialog"]'); return !!d && document.activeElement !== document.body && d.contains(document.activeElement) }), 'history dialog receives initial focus')
await page.screenshot({ path: SHOTS + '/02-history-empty-1400x900.png' })
await page.keyboard.press('Escape')
await dialogGone()
const focusAfterHistory = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))
check(focusAfterHistory === 'Request history', 'history close returns focus to trigger (got ' + focusAfterHistory + ')')

const cookieButton = page.locator('button[aria-label="Cookie jar"]')
await cookieButton.click()
await page.getByRole('heading', { name: 'Cookie jar' }).waitFor({ state: 'visible', timeout: TIMEOUT })
await page.getByText('No cookies captured yet.').waitFor({ state: 'visible', timeout: TIMEOUT })
const cookieDialog = page.locator('[role="dialog"]').first()
const cookieText = await cookieDialog.innerText()
check(cookieText.includes('No cookies captured yet.'), 'cookie jar empty state text shown')
check(await page.evaluate(() => { const d = document.querySelector('[role="dialog"]'); return !!d && document.activeElement !== document.body && d.contains(document.activeElement) }), 'cookie jar dialog receives initial focus')
await page.screenshot({ path: SHOTS + '/03-cookies-empty-1400x900.png' })
await page.keyboard.press('Escape')
await dialogGone()
const focusAfterCookies = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))
check(focusAfterCookies === 'Cookie jar', 'cookie jar close returns focus to trigger (got ' + focusAfterCookies + ')')

await page.locator('[role="treeitem"][aria-label="Json"]').click()
await page.waitForFunction(() => document.querySelector('input[aria-label="Request URL"]')?.value === '{{baseUrl}}/json', null, { timeout: TIMEOUT })
check((await page.locator('input[aria-label="Request URL"]').inputValue()) === '{{baseUrl}}/json', 'workspace request opens in a tab with its template URL')

const dims = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight, sw: document.documentElement.scrollWidth, bsw: document.body.scrollWidth }))
check(dims.w === 1400 && dims.h === 900, 'viewport is 1400x900 (got ' + dims.w + 'x' + dims.h + ')')
check(dims.sw <= 1401 && dims.bsw <= 1401, 'no horizontal overflow at 1400x900')
return { ok: fails.length === 0, fails, evidence: { tree, focusAfterHistory, focusAfterCookies, dims } }
`

const SEND_RESPONSE_BODY = `
const SHOTS = __SHOTS__
const BASE = __BASE__
const CLOSED_PORT = __CLOSED_PORT__
await closeModals()
await page.setViewportSize({ width: 1400, height: 900 })
await closeModals()
await page.locator('button[aria-label="New request tab"]').click()
await sleep(150)
await selectDev()
const urlInput = page.locator('input[aria-label="Request URL"]')
const viewer = () => page.locator('section[aria-label="Response viewer"]').innerText()

await urlInput.fill(BASE + '/json')
await page.getByRole('button', { name: 'Send', exact: true }).click()
await waitStatus(200)
await page.waitForFunction((needle) => (document.querySelector('section[aria-label="Response viewer"]')?.innerText ?? '').includes(needle), 'hello from qa loopback', { timeout: 5000 })
const viewerText = await viewer()
check(
  viewerText.includes('200 OK') && (await page.locator('[aria-label="Status 200 OK"]').count()) === 1,
  'response shows a Status 200 OK badge',
)
await clearToasts()
await page.screenshot({ path: SHOTS + '/04-response-1400x900.png' })
await waitSendIdle()

await urlInput.fill(BASE + '/slow')
await page.getByRole('button', { name: 'Send', exact: true }).click()
let loadingObserved = false
try {
  await page.locator('section[aria-label="Response viewer"] [role="status"]').waitFor({ state: 'visible', timeout: 1500 })
  loadingObserved = true
} catch (error) {
  loadingObserved = false
}
await page.waitForFunction((needle) => (document.querySelector('section[aria-label="Response viewer"]')?.innerText ?? '').includes(needle), 'slow', { timeout: 6000 })
await waitSendIdle()
check(loadingObserved, 'loading state is visible while a request is in flight')

await urlInput.fill(BASE + '/status/404')
await page.getByRole('button', { name: 'Send', exact: true }).click()
await waitStatus(404)
await waitSendIdle()
const statuses = await page.evaluate(() => Array.from(document.querySelectorAll('[aria-label^="Status "]')).map((el) => el.getAttribute('aria-label')))
check(statuses.some((label) => label && label.startsWith('Status 404')), 'response shows Status 404')

await urlInput.fill('http://127.0.0.1:' + CLOSED_PORT + '/unreachable')
await page.getByRole('button', { name: 'Send', exact: true }).click()
await page.locator('section[aria-label="Response viewer"] [role="alert"]').waitFor({ state: 'visible', timeout: 8000 })
const errorText = await page.locator('section[aria-label="Response viewer"] [role="alert"]').innerText()
check(errorText.trim().length > 20, 'network failure renders an error state')
check(!(await viewer()).includes('Status 404'), 'previous status is cleared on failure')
await clearToasts()
await page.screenshot({ path: SHOTS + '/05-error-1400x900.png' })
await waitSendIdle()
const dims = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: window.innerWidth }))
check(dims.sw <= dims.w + 1, 'no horizontal overflow after responses')
return { ok: fails.length === 0, fails, evidence: { loadingObserved, statuses, errorText: errorText.slice(0, 160), dims } }
`

const HISTORY_BODY = `
const SHOTS = __SHOTS__
const BASE = __BASE__
const UI_SECRET = __UI_SECRET__
const SEED_SECRET = __SEED_SECRET__
await page.setViewportSize({ width: 1400, height: 900 })
await page.keyboard.press('Escape')
await sleep(100)
const seed = {
  id: 'qa-seed-entry-1',
  method: 'GET',
  url: 'https://api.example.test/private?token=' + SEED_SECRET + '&key=1',
  workspaceRoot: null,
  requestPath: null,
  requestName: null,
  status: 200,
  statusText: 'OK',
  durationMs: 12,
  errorCode: null,
  timestamp: Date.now() - 60000,
}
await page.evaluate((value) => { localStorage.setItem('ferroapi.request-history.v1', JSON.stringify({ version: 1, entries: [value] })) }, seed)
await page.reload({ waitUntil: 'domcontentloaded' })
await waitShell()
await waitWorkspace()
const historyButton = page.locator('button[aria-label="Request history"]')
const entriesSelector = 'ul[aria-label="Request history entries"] > li'
await historyButton.click()
await page.locator(entriesSelector).first().waitFor({ state: 'visible', timeout: TIMEOUT })
const seededRows = await page.locator(entriesSelector).allInnerTexts()
check(seededRows.length === 1, 'seeded history entry loads')
check(!seededRows.join('\\n').includes(SEED_SECRET), 'seeded query secret is not rendered')
check(seededRows[0].includes('token=***'), 'history masks seeded query values')
await page.keyboard.press('Escape')
await dialogGone()

await page.locator('button[aria-label="New request tab"]').click()
await sleep(150)
await selectDev()
const urlInput = page.locator('input[aria-label="Request URL"]')
await urlInput.fill(BASE + '/json')
await page.getByRole('button', { name: 'Send', exact: true }).click()
await waitStatus(200)
await waitSendIdle()
await sleep(80)
await urlInput.fill(BASE + '/echo')
await page.getByRole('button', { name: 'Send', exact: true }).click()
await page.waitForFunction((needle) => (document.querySelector('section[aria-label="Response viewer"]')?.innerText ?? '').includes(needle), '/echo', { timeout: 6000 })
await waitSendIdle()

await historyButton.click()
await page.locator(entriesSelector).first().waitFor({ state: 'visible', timeout: TIMEOUT })
await page.waitForFunction((selector) => document.querySelectorAll(selector).length === 3, entriesSelector, { timeout: 3000 }).catch(() => {})
const entries = await page.locator(entriesSelector).allInnerTexts()
check(entries.length === 3, 'history lists 3 entries (got ' + entries.length + ')')
check(entries[0] && entries[0].includes('/echo'), 'newest entry is /echo')
check(entries[1] && entries[1].includes('/json'), 'second entry is /json')
check(entries[2] && entries[2].includes('token=***'), 'oldest seeded entry stays masked')
const html = await page.evaluate(() => document.documentElement.outerHTML)
check(!html.includes(UI_SECRET), 'raw environment secret is absent from the DOM')
check(!html.includes(SEED_SECRET), 'raw seeded query secret is absent from the DOM')
await clearToasts()
await page.screenshot({ path: SHOTS + '/06-history-1400x900.png' })

await page.locator(entriesSelector + ' button').first().click()
await dialogGone()
await page.waitForFunction(() => (document.querySelector('input[aria-label="Request URL"]')?.value ?? '').includes('/echo'), null, { timeout: TIMEOUT })
const restoredUrl = await page.locator('input[aria-label="Request URL"]').inputValue()
check(restoredUrl.includes('/echo'), 'restoring a history entry reopens a safe scratch view')
const htmlAfterRestore = await page.evaluate(() => document.documentElement.outerHTML)
check(!htmlAfterRestore.includes(SEED_SECRET) && !htmlAfterRestore.includes(UI_SECRET), 'restored view contains no raw secrets')

await historyButton.click()
await page.locator(entriesSelector).first().waitFor({ state: 'visible', timeout: TIMEOUT })
const historyDialog = page.locator('[role="dialog"]').first()
await historyDialog.locator('button', { hasText: 'Clear history' }).first().click()
const alert = page.locator('[role="alertdialog"]')
await alert.waitFor({ state: 'visible', timeout: TIMEOUT })
check((await alert.innerText()).includes('Clear request history?'), 'clear history confirmation opens')
check(await page.evaluate(() => { const d = document.querySelector('[role="alertdialog"]'); return !!d && d.contains(document.activeElement) }), 'confirmation dialog receives focus')
await alert.getByRole('button', { name: 'Cancel', exact: true }).click()
await alertGone()
check((await page.locator(entriesSelector).count()) === 3, 'Cancel keeps history entries')

await historyDialog.locator('button', { hasText: 'Clear history' }).first().click()
await alert.waitFor({ state: 'visible', timeout: TIMEOUT })
await alert.getByRole('button', { name: 'Clear history', exact: true }).click()
await alertGone()
await page.getByText('No history yet. Sent requests will appear here.').waitFor({ state: 'visible', timeout: TIMEOUT })
const stored = await page.evaluate(() => localStorage.getItem('ferroapi.request-history.v1'))
check(stored !== null && JSON.parse(stored).entries.length === 0, 'history is cleared in local storage')
await page.keyboard.press('Escape')
await dialogGone()
return { ok: fails.length === 0, fails, evidence: { entries: entries.length, restoredUrl, seededMasked: true } }
`

const COMPLETION_BODY = `
const SHOTS = __SHOTS__
const UI_SECRET = __UI_SECRET__
await closeModals()
await page.setViewportSize({ width: 1400, height: 900 })
await closeModals()
await page.locator('button[aria-label="New request tab"]').click()
await sleep(150)
await selectDev()
const urlInput = page.locator('input[aria-label="Request URL"]')
const listbox = page.locator('[role="listbox"][aria-label="Environment variables"]')
const listGone = () => page.waitForFunction(() => document.querySelector('[role="listbox"][aria-label="Environment variables"]') === null, null, { timeout: 3000 })

async function clearUrl() {
  await urlInput.click()
  await page.keyboard.press('Control+A')
  await page.keyboard.press('Backspace')
}

await clearUrl()
await page.keyboard.type('{{')
await listbox.waitFor({ state: 'visible', timeout: 5000 })
const options = await listbox.locator('[role="option"]').evaluateAll((nodes) => nodes.map((node) => ({
  name: (node.querySelector('span.font-mono')?.textContent ?? '').trim(),
  text: (node.textContent ?? '').trim(),
  selected: node.getAttribute('aria-selected') === 'true',
})))
equal(options.map((option) => option.name), ['baseUrl', 'publicLabel', 'qaSecret'], 'completion lists environment variables sorted')
check(options[0]?.selected === true, 'first option is active initially')
const secretOption = options.find((option) => option.name === 'qaSecret')
check(!!secretOption && secretOption.text.includes('secret') && secretOption.text.includes('********'), 'secret variable shows a lock label and mask')
const listHtml = await listbox.evaluate((el) => el.outerHTML)
const rootHtml = await page.evaluate(() => document.documentElement.outerHTML)
check(!listHtml.includes(UI_SECRET) && !rootHtml.includes(UI_SECRET), 'secret value never enters the DOM or completion list')
await clearToasts()
await page.screenshot({ path: SHOTS + '/07-completion-1400x900.png' })

await page.keyboard.press('ArrowDown')
const secondSelected = await listbox.locator('[role="option"]').nth(1).getAttribute('aria-selected')
check(secondSelected === 'true', 'ArrowDown moves the active option')
await page.keyboard.press('Enter')
await listGone()
check((await urlInput.inputValue()) === '{{publicLabel}}', 'Enter inserts the active variable (got ' + (await urlInput.inputValue()) + ')')
check((await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) === 'Request URL', 'focus stays in the URL input after Enter')

await clearUrl()
await page.keyboard.type('{{base')
await listbox.waitFor({ state: 'visible', timeout: 4000 })
const filtered = await listbox.locator('[role="option"]').allInnerTexts()
check(filtered.length === 1 && filtered[0].includes('baseUrl'), 'typing filters completion options')
await page.keyboard.press('Escape')
await listGone()
check((await urlInput.inputValue()) === '{{base', 'Escape closes completion without changing the input')
check((await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) === 'Request URL', 'focus stays in the URL input after Escape')

await clearUrl()
await page.keyboard.type('{{base')
await listbox.waitFor({ state: 'visible', timeout: 4000 })
await page.keyboard.press('Tab')
await listGone()
check((await urlInput.inputValue()) === '{{baseUrl}}', 'Tab inserts the selected variable')
check((await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) === 'Request URL', 'focus stays in the URL input after Tab')

await clearUrl()
await page.keyboard.type('{{')
await listbox.waitFor({ state: 'visible', timeout: 4000 })
await page.keyboard.press('ArrowUp')
const lastSelected = await listbox.locator('[role="option"]').last().getAttribute('aria-selected')
check(lastSelected === 'true', 'ArrowUp wraps to the last option')
await page.keyboard.press('Escape')
await listGone()

await page.getByRole('tab', { name: 'Headers' }).click()
await page.getByRole('button', { name: 'Add header' }).click()
const headerValue = page.locator('input[aria-label="Request header value 1"]')
await headerValue.click()
await page.keyboard.type('{{')
await listbox.waitFor({ state: 'visible', timeout: 4000 })
check((await listbox.locator('[role="option"]').count()) === 3, 'headers value field offers variable completion')
await clearToasts()
await page.screenshot({ path: SHOTS + '/08-completion-header-1400x900.png' })
await page.keyboard.press('Escape')
await listGone()

await page.getByRole('tab', { name: 'Auth' }).click()
await page.locator('#auth-type').selectOption('bearer')
const tokenInput = page.locator('#auth-token')
await tokenInput.click()
await page.keyboard.type('{{')
await listbox.waitFor({ state: 'visible', timeout: 4000 })
check((await tokenInput.getAttribute('type')) === 'password', 'auth token field stays masked')
check((await listbox.locator('[role="option"]').count()) === 3, 'auth token field offers variable completion')
const authHtml = await page.evaluate(() => document.documentElement.outerHTML)
check(!authHtml.includes(UI_SECRET), 'secret value is absent from the DOM in auth completion')
await page.keyboard.press('Escape')
await listGone()
const finalHtml = await page.evaluate(() => document.documentElement.outerHTML)
check(!finalHtml.includes(UI_SECRET), 'secret value never appears while typing in template fields')
return { ok: fails.length === 0, fails, evidence: { options: options.map((o) => o.name), filtered: filtered.length } }
`

const COOKIE_BODY = `
const SHOTS = __SHOTS__
const BASE = __BASE__
const COOKIE_SECRET = __COOKIE_SECRET__
await closeModals()
await page.setViewportSize({ width: 1400, height: 900 })
await closeModals()
await page.locator('button[aria-label="New request tab"]').click()
await sleep(150)
await selectDev()
const urlInput = page.locator('input[aria-label="Request URL"]')
await urlInput.fill(BASE + '/set-cookie')
await page.getByRole('button', { name: 'Send', exact: true }).click()
await waitStatus(200)
await waitSendIdle()
const cookieButton = page.locator('button[aria-label="Cookie jar"]')
await cookieButton.click()
await page.getByRole('heading', { name: 'Cookie jar' }).waitFor({ state: 'visible', timeout: TIMEOUT })
const dialog = page.locator('[role="dialog"]').first()
await dialog.locator('table tbody tr').first().waitFor({ state: 'visible', timeout: 5000 })
const rows = await page.locator('table tbody tr').allInnerTexts()
const cookieCells = await page.locator('table tbody tr').evaluateAll((trs) => trs.map((tr) => Array.from(tr.querySelectorAll('th, td')).map((cell) => (cell.textContent ?? '').trim())))
function cookieRow(name) { return cookieCells.find((cells) => cells[0] === name) ?? [] }
const sessionRow = cookieRow('qa_session')
const themeRow = cookieRow('qa_theme')
check(rows.length === 2, 'cookie jar lists 2 cookies (got ' + rows.length + ')')
check(rows.some((row) => row.includes('qa_session')), 'qa_session cookie is listed')
check(rows.some((row) => row.includes('qa_theme')), 'qa_theme cookie is listed')
check(sessionRow[1] === '127.0.0.1' && sessionRow[2] === '/' && sessionRow[4].includes('HttpOnly'), 'qa_session shows loopback host scope, root path and HttpOnly')
check(themeRow[1] === '127.0.0.1' && themeRow[2] === '/api', 'qa_theme shows loopback host scope and /api path')
check(rows.some((row) => row.includes('qa_session') && row.includes('HttpOnly')), 'HttpOnly flag is shown for qa_session')
check(sessionRow[5] === '********' && themeRow[5] === '********', 'both cookie values are masked')
const dialogText = await dialog.innerText()
check(dialogText.includes('********'), 'cookie values are masked')
const html = await page.evaluate(() => document.documentElement.outerHTML)
check(!html.includes(COOKIE_SECRET), 'raw cookie value is absent from the DOM')
await clearToasts()
await page.screenshot({ path: SHOTS + '/09-cookie-jar-1400x900.png' })

const deleteTheme = page.locator('button[aria-label^="Delete cookie qa_theme"]')
const alert = page.locator('[role="alertdialog"]')
await deleteTheme.click()
await alert.waitFor({ state: 'visible', timeout: TIMEOUT })
check((await alert.innerText()).includes('Delete cookie?'), 'delete cookie confirmation opens')
check(await page.evaluate(() => { const d = document.querySelector('[role="alertdialog"]'); return !!d && d.contains(document.activeElement) }), 'delete confirmation receives focus')
await alert.getByRole('button', { name: 'Cancel', exact: true }).click()
await alertGone()
check((await page.locator('table tbody tr').count()) === 2, 'Cancel keeps the cookie')

await deleteTheme.click()
await alert.waitFor({ state: 'visible', timeout: TIMEOUT })
await alert.getByRole('button', { name: 'Delete cookie', exact: true }).click()
await alertGone()
await page.waitForFunction(() => document.querySelectorAll('table tbody tr').length === 1, null, { timeout: 3000 })
const remaining = await page.locator('table tbody tr').allInnerTexts()
check(remaining.length === 1 && remaining[0].includes('qa_session'), 'deleting qa_theme removes only that cookie')

await dialog.getByRole('button', { name: 'Clear jar', exact: true }).click()
await alert.waitFor({ state: 'visible', timeout: TIMEOUT })
check((await alert.innerText()).includes('Clear cookie jar?'), 'clear jar confirmation opens')
await alert.getByRole('button', { name: 'Cancel', exact: true }).click()
await alertGone()
check((await page.locator('table tbody tr').count()) === 1, 'Cancel keeps the cookie jar')

await dialog.getByRole('button', { name: 'Clear jar', exact: true }).click()
await alert.waitFor({ state: 'visible', timeout: TIMEOUT })
await alert.getByRole('button', { name: 'Clear jar', exact: true }).click()
await alertGone()
await page.getByText('No cookies captured yet.').waitFor({ state: 'visible', timeout: TIMEOUT })
check((await page.locator('table tbody tr').count()) === 0, 'clear jar removes all cookies')
await dialog.getByRole('button', { name: 'Refresh', exact: true }).click()
await sleep(350)
check((await page.getByText('No cookies captured yet.').count()) === 1, 'Refresh keeps the empty state without an error')
const afterHtml = await page.evaluate(() => document.documentElement.outerHTML)
check(!afterHtml.includes(COOKIE_SECRET), 'raw cookie value never enters the DOM after clearing')

await page.locator('button[aria-label="Close cookie jar"]').click()
await dialogGone()
const focusAfter = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))
check(focusAfter === 'Cookie jar', 'closing the cookie jar returns focus to its trigger (got ' + focusAfter + ')')
return { ok: fails.length === 0, fails, evidence: { rows: rows.length, remaining: remaining.length, focusAfter } }
`

const REDACTION_BODY = `
const SHOTS = __SHOTS__
const BASE = __BASE__
const CLOSED_PORT = __CLOSED_PORT__
const UI_SECRET = __UI_SECRET__
await closeModals()
await page.setViewportSize({ width: 1400, height: 900 })
await closeModals()
await page.locator('button[aria-label="New request tab"]').click()
await sleep(150)
await selectDev()

const urlInput = page.locator('input[aria-label="Request URL"]')
const viewer = page.locator('section[aria-label="Response viewer"]')
await urlInput.fill('{{baseUrl}}/echo/secret?token={{qaSecret}}')
await sleep(120)
await page.keyboard.press('Escape')
await page.getByRole('tab', { name: 'Auth' }).click()
await page.locator('#auth-type').selectOption('bearer')
const tokenInput = page.locator('#auth-token')
await tokenInput.click()
await page.keyboard.type('{{qaSecret}}')
await sleep(120)
await page.keyboard.press('Escape')
await sleep(150)
check((await tokenInput.inputValue()) === '{{qaSecret}}', 'auth token keeps the template variable instead of the resolved secret')
check(!(await page.evaluate(() => document.documentElement.outerHTML)).includes(UI_SECRET), 'raw secret is absent while editing the request')

await page.getByRole('button', { name: 'Send', exact: true }).click()
await waitStatus(200)
await waitSendIdle()
await page.waitForFunction(() => (document.querySelector('section[aria-label="Response viewer"]')?.innerText ?? '').includes('[REDACTED]'), null, { timeout: 6000 })
const bodyText = await viewer.innerText()
check(bodyText.includes('[REDACTED]'), 'response body shows the [REDACTED] marker')
check(!bodyText.includes(UI_SECRET), 'response view contains no raw secret')
check(!(await page.evaluate(() => document.documentElement.outerHTML)).includes(UI_SECRET), 'response DOM contains no raw secret')
await clearToasts()
await page.screenshot({ path: SHOTS + '/16-redacted-response-body-1400x900.png' })

await page.locator('#response-tab-headers').click()
await viewer.locator('table caption').waitFor({ state: 'attached', timeout: 4000 })
const headersText = await viewer.innerText()
check(headersText.includes('[REDACTED]'), 'response headers show the [REDACTED] marker')
check(!headersText.includes(UI_SECRET), 'response headers contain no raw secret')
check((await viewer.locator('table tbody tr').count()) > 0, 'response headers table renders rows')
await page.screenshot({ path: SHOTS + '/17-redacted-response-headers-1400x900.png' })

await urlInput.fill('http://127.0.0.1:' + CLOSED_PORT + '/fail?token={{qaSecret}}')
await sleep(120)
await page.keyboard.press('Escape')
await page.getByRole('button', { name: 'Send', exact: true }).click()
const errorAlert = viewer.locator('[role="alert"]')
await errorAlert.waitFor({ state: 'visible', timeout: 8000 })
await waitSendIdle()
const errorText = await errorAlert.innerText()
check(errorText.includes('Could not connect') || errorText.trim().length > 30, 'network error renders an error state with details')
check(!errorText.includes(UI_SECRET), 'error view contains no raw secret')
check(!(await page.evaluate(() => document.documentElement.outerHTML)).includes(UI_SECRET), 'error DOM contains no raw secret')
await clearToasts()
await page.screenshot({ path: SHOTS + '/18-redacted-error-1400x900.png' })

await page.locator('select[aria-label="Request transport"]').selectOption('sse')
await urlInput.fill('{{baseUrl}}/sse?token={{qaSecret}}&hold=1')
await sleep(120)
await page.keyboard.press('Escape')
const stream = page.locator('section[aria-label="Live connection viewer"]')
await stream.waitFor({ state: 'visible', timeout: 5000 })
await page.locator('section[aria-label="Request builder"] button[title="Connect (Ctrl+Enter)"]').click()
await page.waitForFunction(() => {
  const el = document.querySelector('section[aria-label="Live connection viewer"]')
  return !!el && el.innerText.includes('[REDACTED]') && el.innerText.includes('seq')
}, null, { timeout: 8000 })
await page.waitForFunction(() => {
  const el = document.querySelector('section[aria-label="Live connection viewer"]')
  const text = el?.innerText ?? ''
  return text.includes('"seq":1') && text.includes('"seq":2') && text.includes('"token":"[REDACTED]"')
}, null, { timeout: 5000 })
await clearToasts()
const streamText = await stream.innerText()
check(streamText.includes('token=[REDACTED]'), 'stream opened URL shows the redacted secret marker')
check(streamText.includes('"token":"[REDACTED]"'), 'stream message payload shows the redacted secret marker')
check((await stream.getByText('Open', { exact: true }).count()) > 0, 'stream connection reports open status')
check(streamText.includes('"seq":1') && streamText.includes('"seq":2'), 'stream view renders live SSE events')
check(!streamText.includes(UI_SECRET), 'stream view contains no raw secret')
check(!(await page.evaluate(() => document.documentElement.outerHTML)).includes(UI_SECRET), 'stream DOM contains no raw secret')
await page.screenshot({ path: SHOTS + '/19-redacted-stream-1400x900.png' })
await stream.locator('button', { hasText: 'Disconnect' }).first().click()
await sleep(300)
return { ok: fails.length === 0, fails, evidence: { bodyMarker: bodyText.includes('[REDACTED]'), headersMarker: headersText.includes('[REDACTED]'), errorMarker: errorText.includes('[REDACTED]'), errorText: errorText.slice(0, 160), streamMarker: streamText.includes('token=[REDACTED]'), payloadMarker: streamText.includes('"token":"[REDACTED]"') } }
`

const THEME_PREVIEW_BODY = `
const SHOTS = __SHOTS__
await closeModals()
await page.setViewportSize({ width: 1400, height: 900 })
await page.reload({ waitUntil: 'domcontentloaded' })
await waitShell()
await waitWorkspace()
await sleep(250)
const startTheme = await page.evaluate(() => document.documentElement.dataset.theme)
check(startTheme === 'ferro-dark', 'app starts on the saved Ferro Dark theme (got ' + startTheme + ')')
const trigger = page.locator('button[aria-label="Open settings"]')
await trigger.click()
await page.getByRole('heading', { name: 'Settings' }).waitFor({ state: 'visible', timeout: TIMEOUT })
const labels = __LABELS__
const radioCounts = []
for (const label of labels) {
  radioCounts.push(await page.locator('input[type="radio"][aria-label="' + label + '"]').count())
}
check(radioCounts.every((count) => count === 1), 'settings shows all 8 theme radios (got ' + JSON.stringify(radioCounts) + ')')
check(await page.evaluate(() => { const d = document.querySelector('[role="dialog"]'); return !!d && d.contains(document.activeElement) && document.activeElement !== document.body }), 'settings dialog receives initial focus')

let focusInside = true
let focusRingFound = null
let focusRingShot = false
for (let i = 0; i < 40; i++) {
  await page.keyboard.press('Tab')
  const info = await page.evaluate(() => {
    const d = document.querySelector('[role="dialog"]')
    const a = document.activeElement
    let ring = null
    if (a && a !== document.body) {
      const own = getComputedStyle(a)
      if (own.outlineStyle !== 'none' && own.outlineWidth !== '0px') ring = own.outlineStyle + ' ' + own.outlineWidth
      if (!ring && a.nextElementSibling) {
        const sibling = getComputedStyle(a.nextElementSibling)
        if (sibling.outlineStyle !== 'none' && sibling.outlineWidth !== '0px') ring = sibling.outlineStyle + ' ' + sibling.outlineWidth
      }
    }
    return { inside: !!d && d.contains(a), type: a ? a.getAttribute('type') : null, label: a ? String(a.getAttribute('aria-label') || a.id || a.textContent || '').trim().slice(0, 40) : null, ring }
  })
  if (!info.inside) { focusInside = false; break }
  if (info.ring && !focusRingFound) focusRingFound = info.label + ': ' + info.ring
  if (i > 10 && info.type === 'radio' && info.ring) {
    await page.screenshot({ path: SHOTS + '/11-settings-focus-ring-1400x900.png' })
    focusRingShot = true
    break
  }
}
check(focusInside, 'Tab keeps keyboard focus trapped inside the settings dialog')
check(!!focusRingFound, 'keyboard focus draws a visible focus outline')
check(focusRingShot, 'settings focus ring screenshot captured on a keyboard-focused theme radio')

async function selectRadio(label) {
  const radio = page.locator('input[type="radio"][aria-label="' + label + '"]')
  try {
    await radio.check({ timeout: 1200 })
    return
  } catch (error) {
    // Fall back to clicking the wrapping label when the input is visually hidden.
  }
  await page.locator('label').filter({ has: radio }).first().click()
}

const themeInfo = {}
const targets = [
  { id: 'ferro-light', label: 'Ferro Light' },
  { id: 'dracula', label: 'Dracula' },
  { id: 'ferro-dark', label: 'Ferro Dark' },
]
for (const target of targets) {
  await selectRadio(target.label)
  await sleep(140)
  const info = await page.evaluate(() => {
    const el = document.querySelector('#root > div')
    const style = el ? getComputedStyle(el) : null
    function toRgb(color) {
      const canvas = document.createElement('canvas')
      canvas.width = 1
      canvas.height = 1
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 1, 1)
      const data = ctx.getImageData(0, 0, 1, 1).data
      return [data[0], data[1], data[2]]
    }
    function luminance(rgb) {
      const linear = rgb.map((value) => { const n = value / 255; return n <= 0.04045 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4) })
      return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
    }
    const fg = toRgb(style.color)
    const bg = toRgb(style.backgroundColor)
    const lf = luminance(fg)
    const lb = luminance(bg)
    const contrast = (Math.max(lf, lb) + 0.05) / (Math.min(lf, lb) + 0.05)
    return {
      theme: document.documentElement.dataset.theme,
      dark: document.documentElement.classList.contains('dark'),
      fg,
      bg,
      contrast: Math.round(contrast * 100) / 100,
      bgLum: Math.round(lb * 1000) / 1000,
    }
  })
  themeInfo[target.id] = info
  check(info.theme === target.id, 'theme preview applies ' + target.id + ' (got ' + info.theme + ')')
  check(info.contrast >= 4.5, 'theme ' + target.id + ' text contrast >= 4.5 (got ' + info.contrast + ')')
  if (target.id === 'ferro-light') {
    check(info.dark === false && info.bgLum > 0.5, 'Ferro Light uses a light surface without the dark class')
  } else {
    check(info.dark === true && info.bgLum < 0.25, target.id + ' uses a dark surface with the dark class')
  }
  await page.screenshot({ path: SHOTS + '/10-theme-' + target.id + '-1400x900.png' })
}

await page.keyboard.press('Escape')
await dialogGone()
await sleep(200)
const revertedTheme = await page.evaluate(() => document.documentElement.dataset.theme)
check(revertedTheme === 'ferro-dark', 'Escape restores the saved theme (got ' + revertedTheme + ')')
const focusAfterSettings = await page.evaluate(() => {
  const a = document.activeElement
  if (!a || a === document.body) return '(body)'
  return String(a.getAttribute('aria-label') || a.getAttribute('title') || a.textContent || '').trim().slice(0, 80) || a.tagName.toLowerCase()
})
check(focusAfterSettings === 'Open settings', 'closing settings returns focus to its trigger (got ' + focusAfterSettings + ')')
return { ok: fails.length === 0, fails, evidence: { radioCounts, focusRingFound, themeInfo, revertedTheme, focusAfterSettings } }
`.replace('__LABELS__', JSON.stringify(THEME_LABELS))

const THEME_SAVE_NORD_BODY = `
await closeModals()
await page.locator('button[aria-label="Open settings"]').click()
await page.getByRole('heading', { name: 'Settings' }).waitFor({ state: 'visible', timeout: TIMEOUT })
async function selectRadio(label) {
  const radio = page.locator('input[type="radio"][aria-label="' + label + '"]')
  try { await radio.check({ timeout: 1200 }); return } catch (error) {}
  await page.locator('label').filter({ has: radio }).first().click()
}
await selectRadio('Nord')
await sleep(150)
const previewTheme = await page.evaluate(() => document.documentElement.dataset.theme)
check(previewTheme === 'nord', 'preview switches to Nord')
await page.getByRole('button', { name: 'Save settings', exact: true }).click()
await dialogGone()
await sleep(300)
const savedTheme = await page.evaluate(() => document.documentElement.dataset.theme)
check(savedTheme === 'nord', 'saving settings keeps Nord active (got ' + savedTheme + ')')
return { ok: fails.length === 0, fails, evidence: { previewTheme, savedTheme } }
`

const THEME_RELOAD_REVERT_BODY = `
await page.reload({ waitUntil: 'domcontentloaded' })
await waitShell()
await sleep(400)
const reloadedTheme = await page.evaluate(() => document.documentElement.dataset.theme)
check(reloadedTheme === 'nord', 'saved theme nord persists after reload (got ' + reloadedTheme + ')')
await page.locator('button[aria-label="Open settings"]').click()
await page.getByRole('heading', { name: 'Settings' }).waitFor({ state: 'visible', timeout: TIMEOUT })
async function selectRadio(label) {
  const radio = page.locator('input[type="radio"][aria-label="' + label + '"]')
  try { await radio.check({ timeout: 1200 }); return } catch (error) {}
  await page.locator('label').filter({ has: radio }).first().click()
}
await selectRadio('Ferro Dark')
await page.getByRole('button', { name: 'Save settings', exact: true }).click()
await dialogGone()
await sleep(250)
const restoredTheme = await page.evaluate(() => document.documentElement.dataset.theme)
check(restoredTheme === 'ferro-dark', 'switching back to Ferro Dark is saved (got ' + restoredTheme + ')')
return { ok: fails.length === 0, fails, evidence: { reloadedTheme, restoredTheme } }
`

const LAYOUT_BODY = `
const SHOTS = __SHOTS__
const BASE = __BASE__
await closeModals()
await page.setViewportSize({ width: 900, height: 600 })
await page.reload({ waitUntil: 'domcontentloaded' })
await page.setViewportSize({ width: 900, height: 600 })
await waitShell()
await waitWorkspace()
await sleep(350)
const dims = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight, sw: document.documentElement.scrollWidth, bsw: document.body.scrollWidth }))
check(dims.w === 900 && dims.h === 600, 'viewport is 900x600 (got ' + dims.w + 'x' + dims.h + ')')
check(dims.sw <= 901 && dims.bsw <= 901, 'no horizontal overflow at 900x600 (scrollWidth ' + dims.sw + ')')
const boxes = await page.evaluate(() => {
  function rect(selector) {
    const el = document.querySelector(selector)
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom), visible: r.width > 0 && r.height > 0 }
  }
  return {
    aside: rect('aside'),
    url: rect('input[aria-label="Request URL"]'),
    send: rect('section[aria-label="Request builder"] button[title^="Send request"]'),
    response: rect('section[aria-label="Response viewer"]'),
  }
})
function inside(rect) {
  return !!rect && rect.visible && rect.x >= -1 && rect.y >= -1 && rect.right <= 901 && rect.bottom <= 601
}
check(inside(boxes.aside), 'sidebar is visible inside 900x600')
check(inside(boxes.url) && boxes.url.w > 100, 'request URL input is visible inside 900x600')
check(inside(boxes.send), 'Send button is visible inside 900x600')
check(!!boxes.response && boxes.response.visible && boxes.response.h > 60 && boxes.response.bottom <= 601, 'response panel is visible inside 900x600')
await page.screenshot({ path: SHOTS + '/12-layout-900x600.png' })

await page.locator('button[aria-label="New request tab"]').click()
await sleep(150)
await selectDev()
const urlInput = page.locator('input[aria-label="Request URL"]')
await urlInput.fill(BASE + '/json')
await page.getByRole('button', { name: 'Send', exact: true }).click()
await waitStatus(200)
await page.waitForFunction((needle) => (document.querySelector('section[aria-label="Response viewer"]')?.innerText ?? '').includes(needle), 'hello from qa loopback', { timeout: 5000 })
await clearToasts()
await page.screenshot({ path: SHOTS + '/13-response-900x600.png' })
const afterDims = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, w: window.innerWidth }))
check(afterDims.sw <= afterDims.w + 1, 'no horizontal overflow after a response at 900x600')
await waitSendIdle()

await page.locator('button[aria-label="Request history"]').click()
await page.getByRole('heading', { name: 'Request history' }).waitFor({ state: 'visible', timeout: TIMEOUT })
await page.locator('ul[aria-label="Request history entries"]').waitFor({ state: 'visible', timeout: TIMEOUT })
const historyBox = await page.evaluate(() => {
  const dialog = document.querySelector('[role="dialog"]')
  if (!dialog) return null
  const r = dialog.getBoundingClientRect()
  return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom) }
})
check(!!historyBox && historyBox.x >= -1 && historyBox.y >= -1 && historyBox.right <= 901 && historyBox.bottom <= 601, 'history dialog fits inside 900x600 (got ' + JSON.stringify(historyBox) + ')')
await page.screenshot({ path: SHOTS + '/14-history-900x600.png' })
await page.keyboard.press('Escape')
await dialogGone()
return { ok: fails.length === 0, fails, evidence: { dims, boxes, afterDims, historyBox } }
`

const EMPTY_WORKSPACE_BODY = `
const SHOTS = __SHOTS__
await closeModals()
await page.setViewportSize({ width: 1400, height: 900 })
await closeModals()
const alreadyEmpty = (await page.getByText('No workspace open').count()) > 0
if (!alreadyEmpty) {
  await page.waitForFunction(() => !document.querySelector('[aria-label="Close workspace"]') || !document.querySelector('[aria-label="Close workspace"]').disabled, null, { timeout: 3000 }).catch(() => {})
  await page.locator('button[aria-label="Close workspace"]').click()
  await page.getByText('No workspace open').first().waitFor({ state: 'visible', timeout: 5000 })
}
check((await page.getByText('No workspace open').count()) > 0, 'empty workspace state is shown')
check((await page.getByRole('button', { name: 'Open workspace', exact: true }).count()) === 1, 'Open workspace action is visible')
const treeCount = await page.locator('[role="treeitem"]').count()
check(treeCount === 0, 'workspace tree is cleared (got ' + treeCount + ' items)')
const envText = await page.locator('select[aria-label="Active environment"]').evaluate((el) => el.textContent ?? '')
check(envText.includes('Open a workspace'), 'environment selector shows the empty-workspace option')
await clearToasts()
await page.screenshot({ path: SHOTS + '/15-empty-workspace-1400x900.png' })
return { ok: fails.length === 0, fails, evidence: { treeCount, envText } }
`

/**
 * Run one UI scenario with a single retry on failure and record it in the report.
 * @param {import('./report.mjs').QaReport} report
 * @param {string} name
 * @param {string} title
 * @param {string} command
 * @param {() => Promise<{ ok: boolean, fails: string[], error: string | null, evidence: any, detail?: string | null }>} runOnce
 * @param {(evidence: any) => Record<string, unknown>} [detailFn]
 */
async function recordScenario(report, name, title, command, runOnce, detailFn) {
  const started = Date.now()
  let attempts = 0
  let outcome = {
    ok: false,
    fails: /** @type {string[]} */ ([]),
    error: 'Scenario did not run',
    evidence: null,
    detail: null,
  }
  while (attempts < 2 && !outcome.ok) {
    attempts += 1
    try {
      outcome = await runOnce()
    } catch (error) {
      outcome = {
        ok: false,
        fails: [],
        error: error instanceof Error ? error.message : String(error),
        evidence: null,
        detail: null,
      }
    }
  }
  const fails = Array.isArray(outcome.fails) ? outcome.fails : []
  const step = {
    id: name,
    suite: 'ui',
    title,
    status: outcome.ok ? 'pass' : 'fail',
    command,
    exitCode: outcome.ok ? 0 : 1,
    durationMs: Date.now() - started,
    attempts,
    flaky: outcome.ok && attempts > 1,
    detail:
      outcome.detail ??
      (outcome.evidence
        ? JSON.stringify(detailFn ? detailFn(outcome.evidence) : outcome.evidence)
        : null),
    error: outcome.ok
      ? null
      : fails.length > 0
        ? fails.join('\n')
        : (outcome.error ?? 'UI scenario failed'),
    evidence: outcome.ok ? null : truncate(JSON.stringify(outcome.evidence ?? {}, null, 2), 3000),
  }
  report.addStep(step)
  return step
}

/**
 * @param {{ repo: string, outDir: string, packageVersion: string }} ctx
 * @param {import('./report.mjs').QaReport} report
 * @param {(id: string, titleOrFn: any, maybeFn?: any) => Promise<any>} runStep
 */
export async function runUiChecks(ctx, report, runStep) {
  const { repo, outDir } = ctx
  const appExe = path.join(repo, 'src-tauri', 'target', 'debug', exeName('ferro-api'))
  const shotsDir = path.join(outDir, 'screenshots')
  const runRoot = await createRunRoot('ui')
  const appdataDir = appDataDirFor(runRoot)
  const backupDir = path.join(runRoot, 'appdata-backup')
  const workspaceDir = path.join(runRoot, 'workspace')
  // Start from a clean screenshot folder so stale images never look like fresh evidence.
  const fixturesOk = await rm(shotsDir, { recursive: true, force: true })
    .then(() => mkdir(shotsDir, { recursive: true }))
    .then(() => true)
    .catch(() => false)

  /** @type {import('node:child_process').ChildProcess | null} */
  let vite = null
  /** @type {import('node:child_process').ChildProcess | null} */
  let app = null
  let server = null
  let sessionName = `qa-${process.pid}-${Date.now().toString(36)}`
  let hadAppData = false
  let appDataRestored = false
  let viteLog = ''
  let attached = false
  let pw = null
  let cleanupDone = false

  report.gitBefore = report.gitBefore ?? null

  // Idempotent cleanup shared by the normal exit path and SIGINT handling.
  const cleanup = async () => {
    if (cleanupDone) {
      return
    }
    cleanupDone = true
    if (attached && pw) {
      await pw(['detach'], 15000).catch(() => undefined)
    }
    if (app?.pid) {
      await killTree(app.pid, repo).catch(() => undefined)
    }
    if (vite?.pid) {
      await killTree(vite.pid, repo).catch(() => undefined)
    }
    if (server) {
      await server.close().catch(() => undefined)
    }
    await delay(600)
    // Restore the real app config directory.
    if (!appDataRestored) {
      try {
        await rm(appdataDir, { recursive: true, force: true })
        if (hadAppData) {
          await cp(backupDir, appdataDir, { recursive: true })
        }
        appDataRestored = true
      } catch (error) {
        console.error(
          `[WARN] Could not restore app config directory ${appdataDir}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    await removeRunRoot(runRoot).catch(() => undefined)
  }
  ctx.cleanup = cleanup

  /**
   * @param {string} message
   */
  const failSetup = (message) => {
    report.addStep({
      id: 'ui.setup',
      suite: 'ui',
      title: 'Prepare browser UI environment',
      status: 'fail',
      command: null,
      exitCode: 1,
      durationMs: 0,
      attempts: 1,
      flaky: false,
      detail: null,
      error: message,
      skippedReason: null,
      evidence: null,
    })
  }

  try {
    if (!fixturesOk) {
      throw new Error('Could not create the screenshot folder')
    }
    if (!(await readExistingFile(appExe))) {
      failSetup(
        `Debug app not found at ${path.relative(repo, appExe)}. Build it with: cargo build --manifest-path src-tauri/Cargo.toml --bin ferro-api`,
      )
      return
    }
    if (await portInUse(1420)) {
      failSetup(
        'Port 1420 is already in use. Close whatever is serving http://localhost:1420 and rerun.',
      )
      return
    }

    // Back up the app config directory before seeding test state/settings.
    hadAppData = await readExistingFile(path.join(appdataDir, 'settings.json'))
    if (hadAppData) {
      await cp(appdataDir, backupDir, { recursive: true })
    } else {
      const stateFile = path.join(appdataDir, 'state.json')
      const settingsFile = path.join(appdataDir, 'settings.json')
      const hasAny = (await readExistingFile(stateFile)) || (await readExistingFile(settingsFile))
      if (hasAny) {
        await cp(appdataDir, backupDir, { recursive: true })
        hadAppData = true
      }
    }

    server = await createQaServer({ slowDelayMs: 900 })
    const closedPort = await allocateFreePort()

    // UI fixture workspace.
    await createWorkspace(workspaceDir, { name: 'QA UI Workspace', defaultEnvironment: 'dev' })
    await writeEnvironment(workspaceDir, 'dev', {
      values: [
        { key: 'baseUrl', value: server.baseUrl },
        { key: 'publicLabel', value: 'qa-public-preview' },
      ],
      secrets: [{ key: 'qaSecret', value: UI_SECRET }],
    })
    await writeJsonFile(safeJoin(workspaceDir, 'Json.ferro.json'), {
      version: 1,
      transport: 'http',
      method: 'GET',
      url: '{{baseUrl}}/json',
      params: [],
      headers: [],
      auth: { type: 'none' },
      body: { type: 'none' },
      description: 'QA JSON request',
    })
    await writeJsonFile(safeJoin(workspaceDir, 'Echo.ferro.json'), {
      version: 1,
      transport: 'http',
      method: 'GET',
      url: '{{baseUrl}}/echo',
      params: [],
      headers: [],
      auth: { type: 'none' },
      body: { type: 'none' },
      description: 'QA echo request',
    })

    // Seed app-local state and settings.
    await mkdir(appdataDir, { recursive: true })
    await writeJsonFile(path.join(appdataDir, 'state.json'), {
      version: 1,
      lastWorkspace: workspaceDir,
    })
    await writeJsonFile(path.join(appdataDir, 'settings.json'), {
      version: 1,
      mockHost: '127.0.0.1',
      mockPort: 8787,
      loadTestRequests: 100,
      loadTestConcurrency: 10,
      loadTestTimeoutMs: 30000,
      theme: 'ferro-dark',
    })

    // Start Vite dev server on the fixed Tauri dev URL.
    vite = spawn(
      process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : 'pnpm',
      process.platform === 'win32'
        ? ['/d', '/s', '/c', 'pnpm exec vite --port 1420 --strictPort']
        : ['exec', 'vite', '--port', '1420', '--strictPort'],
      { cwd: repo, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    vite.stdout?.setEncoding('utf8')
    vite.stderr?.setEncoding('utf8')
    vite.stdout?.on('data', (chunk) => {
      viteLog = (viteLog + String(chunk)).slice(-6000)
    })
    vite.stderr?.on('data', (chunk) => {
      viteLog = (viteLog + String(chunk)).slice(-6000)
    })
    const viteReady = await pollUntil(async () => {
      const response = await fetch('http://localhost:1420/')
      return response.ok
    }, 40000)
    if (!viteReady) {
      throw new Error(
        `Vite dev server did not become ready on http://localhost:1420. Log:\n${viteLog}`,
      )
    }

    // Launch the real debug app with WebView2 remote debugging on a free port.
    const cdpPort = await allocateFreePort()
    app = spawn(appExe, [], {
      cwd: path.dirname(appExe),
      env: {
        ...process.env,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort} --remote-allow-origins=*`,
        WEBVIEW2_USER_DATA_FOLDER: path.join(runRoot, 'webview2'),
      },
      windowsHide: false,
      stdio: 'ignore',
    })
    const cdpReady = await pollUntil(async () => {
      const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
      if (!response.ok) {
        return false
      }
      const targets = await response.json()
      return Array.isArray(targets) && targets.some((target) => target.type === 'page')
    }, 45000)
    if (!cdpReady) {
      throw new Error('WebView2 CDP endpoint did not become ready')
    }
    await delay(700)

    const scratch = path.join(runRoot, 'pw')
    await mkdir(scratch, { recursive: true })
    const pwCli = playwrightCliPath(repo)
    pw = (args, timeoutMs = 60000) =>
      runCommand(process.execPath, [pwCli, `-s=${sessionName}`, ...args], {
        cwd: scratch,
        timeoutMs,
        env: { ...process.env, NO_UPDATE_NOTIFIER: '1' },
      })
    const attach = await pw(['attach', `--cdp=http://127.0.0.1:${cdpPort}`], 30000)
    if (attach.code !== 0) {
      throw new Error(
        `playwright-cli attach failed with exit ${attach.code}: ${truncate(attach.stdout + attach.stderr, 2000)}`,
      )
    }
    attached = true

    const session = makeSession({
      repo,
      outDir,
      runRoot,
      workspaceDir,
      appdataDir,
      session: null,
      pw,
    })
    // Wait for the React shell to render before running scenarios.
    const shellResult = await session.run(
      'wait-shell',
      `await page.waitForFunction(() => document.querySelector('aside') !== null && document.body.innerText.includes('FerroAPI'), null, { timeout: 15000 })\nreturn { ok: true }`,
      30000,
    )
    if (!shellResult.ok) {
      throw new Error(`App shell did not render: ${shellResult.error ?? 'unknown error'}`)
    }
    await delay(600)

    const base = server.baseUrl
    const scriptVars = (body) =>
      body
        .replaceAll('__SHOTS__', JSON.stringify(forwardSlash(shotsDir)))
        .replaceAll('__BASE__', JSON.stringify(base))
        .replaceAll('__UI_SECRET__', JSON.stringify(UI_SECRET))
        .replaceAll('__SEED_SECRET__', JSON.stringify(SEED_QUERY_SECRET))
        .replaceAll('__COOKIE_SECRET__', JSON.stringify(COOKIE_SECRET))
        .replaceAll('__CLOSED_PORT__', JSON.stringify(closedPort))

    const scriptOutcome = (scriptName, body, extras) => async () => {
      const result = await session.run(scriptName, body)
      const extraFails = extras ? await extras(result) : []
      const fails = [...(Array.isArray(result.fails) ? result.fails : []), ...extraFails]
      return {
        ok: result.ok === true && extraFails.length === 0,
        fails,
        error: result.error ?? null,
        evidence: result.evidence ?? {},
        detail: null,
      }
    }

    const scenario = (id, title, scriptName, body, extras, detailFn) =>
      recordScenario(
        report,
        id,
        title,
        `playwright-cli run-code --filename=${scriptName}.js`,
        scriptOutcome(scriptName, body, extras),
        detailFn,
      )

    await scenario(
      'ui.launch-empty',
      'Launch, workspace restore, empty history/cookies/response and focus return',
      'launch-empty',
      `${PRELUDE}\n${scriptVars(LAUNCH_EMPTY_BODY)}`,
      null,
      (evidence) => ({
        focusAfterHistory: evidence.focusAfterHistory,
        focusAfterCookies: evidence.focusAfterCookies,
      }),
    )

    await scenario(
      'ui.send-response',
      'Send requests: success, loading, 404 and network error states',
      'send-response',
      `${PRELUDE}\n${scriptVars(SEND_RESPONSE_BODY)}`,
      null,
      (evidence) => ({ loadingObserved: evidence.loadingObserved, statuses: evidence.statuses }),
    )

    await scenario(
      'ui.history',
      'History: newest-first list, masked query values, restore, clear confirmation and secret safety',
      'history',
      `${PRELUDE}\n${scriptVars(HISTORY_BODY)}`,
      null,
      (evidence) => ({ entries: evidence.entries, restoredUrl: evidence.restoredUrl }),
    )

    await scenario(
      'ui.completion',
      'Variable completion: popup, filtering, Arrow/Enter/Tab/Escape, masked secret, headers and auth fields',
      'completion',
      `${PRELUDE}\n${scriptVars(COMPLETION_BODY)}`,
      null,
      (evidence) => ({ options: evidence.options, filtered: evidence.filtered }),
    )

    await scenario(
      'ui.secret-redaction',
      'Secret redaction: response body and headers, network error and live SSE stream view',
      'secret-redaction',
      `${PRELUDE}\n${scriptVars(REDACTION_BODY)}`,
      null,
      (evidence) => ({
        bodyMarker: evidence.bodyMarker,
        headersMarker: evidence.headersMarker,
        errorMarker: evidence.errorMarker,
        errorText: evidence.errorText,
        streamMarker: evidence.streamMarker,
        payloadMarker: evidence.payloadMarker,
      }),
    )

    await scenario(
      'ui.cookie-jar',
      'Cookie jar: captured entries, masked values, delete/clear confirmations and empty state',
      'cookie-jar',
      `${PRELUDE}\n${scriptVars(COOKIE_BODY)}`,
      null,
      (evidence) => ({ rows: evidence.rows, remaining: evidence.remaining }),
    )

    // Static metadata check: 8 ids across types, theme library and CSS token blocks.
    const themeMetadataExtras = async () => {
      const staticFails = []
      try {
        const settingsTypes = await readFile(path.join(repo, 'src', 'types', 'settings.ts'), 'utf8')
        const themeLib = await readFile(path.join(repo, 'src', 'lib', 'themes.ts'), 'utf8')
        const css = await readFile(path.join(repo, 'src', 'index.css'), 'utf8')
        for (const id of THEME_IDS) {
          if (!settingsTypes.includes(`'${id}'`)) staticFails.push(`THEME_IDS is missing ${id}`)
          if (!themeLib.includes(`id: '${id}'`))
            staticFails.push(`themes.ts metadata is missing ${id}`)
          if (!css.includes(`[data-theme='${id}']`))
            staticFails.push(`index.css palette is missing ${id}`)
        }
        if (!settingsTypes.match(/'ferro-dark'[\s\S]*?'catppuccin-mocha'/)) {
          staticFails.push('THEME_IDS block was not found in src/types/settings.ts')
        }
      } catch (error) {
        staticFails.push(
          `theme metadata could not be read: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      return staticFails
    }

    await scenario(
      'ui.themes-preview',
      'Themes: 8-theme metadata, contrast, preview, keyboard trap/focus ring and Escape revert',
      'themes-preview',
      `${PRELUDE}\n${scriptVars(THEME_PREVIEW_BODY)}`,
      themeMetadataExtras,
      (evidence) => ({ themes: evidence.themeInfo, focusRingFound: evidence.focusRingFound }),
    )

    await recordScenario(
      report,
      'ui.themes-persist',
      'Theme save persists to settings.json and survives reload',
      'playwright-cli run-code --filename=themes-save-nord.js; --filename=themes-reload-revert.js',
      async () => {
        /** @type {string[]} */
        const problems = []
        const saveResult = await session.run(
          'themes-save-nord',
          `${PRELUDE}\n${scriptVars(THEME_SAVE_NORD_BODY)}`,
        )
        if (!saveResult.ok) {
          problems.push(
            ...(saveResult.fails?.length
              ? saveResult.fails
              : [saveResult.error ?? 'theme save scenario failed']),
          )
        }
        let savedFileTheme = null
        try {
          const parsed = JSON.parse(await readFile(path.join(appdataDir, 'settings.json'), 'utf8'))
          savedFileTheme = parsed.theme ?? null
        } catch (error) {
          problems.push(
            `settings.json unreadable after save: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
        if (savedFileTheme !== 'nord') {
          problems.push(
            `settings.json theme should be nord after save (got ${JSON.stringify(savedFileTheme)})`,
          )
        }
        const revertResult = await session.run(
          'themes-reload-revert',
          `${PRELUDE}\n${scriptVars(THEME_RELOAD_REVERT_BODY)}`,
        )
        if (!revertResult.ok) {
          problems.push(
            ...(revertResult.fails?.length
              ? revertResult.fails
              : [revertResult.error ?? 'theme reload/revert scenario failed']),
          )
        }
        let finalFileTheme = null
        try {
          const parsed = JSON.parse(await readFile(path.join(appdataDir, 'settings.json'), 'utf8'))
          finalFileTheme = parsed.theme ?? null
        } catch (error) {
          problems.push(
            `settings.json unreadable after revert: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
        if (finalFileTheme !== 'ferro-dark') {
          problems.push(
            `settings.json theme should be ferro-dark after revert (got ${JSON.stringify(finalFileTheme)})`,
          )
        }
        return {
          ok: problems.length === 0,
          fails: problems,
          error: null,
          evidence: { savedFileTheme, finalFileTheme, saveResult, revertResult },
          detail: JSON.stringify({ savedFileTheme, finalFileTheme }),
        }
      },
    )

    await scenario(
      'ui.layout-900x600',
      '900x600 layout, no overflow, response flow and history dialog fit',
      'layout-900x600',
      `${PRELUDE}\n${scriptVars(LAYOUT_BODY)}`,
      null,
      (evidence) => ({ dims: evidence.dims, historyBox: evidence.historyBox }),
    )

    await scenario(
      'ui.empty-workspace',
      'Empty workspace state after closing the workspace',
      'empty-workspace',
      `${PRELUDE}\n${scriptVars(EMPTY_WORKSPACE_BODY)}`,
      null,
      (evidence) => ({ treeCount: evidence.treeCount }),
    )
  } catch (error) {
    // Setup failures are reported as one failed step so the suite stays honest.
    const message = error instanceof Error ? error.message : String(error)
    const alreadyRecorded = report.steps.some(
      (step) => step.id === 'ui.setup' || step.suite === 'ui',
    )
    if (!alreadyRecorded) {
      report.addStep({
        id: 'ui.setup',
        suite: 'ui',
        title: 'Prepare browser UI environment',
        status: 'fail',
        command: null,
        exitCode: 1,
        durationMs: 0,
        attempts: 1,
        flaky: false,
        detail: null,
        error: truncate(message, 4000),
        skippedReason: null,
        evidence: truncate(viteLog, 2000) || null,
      })
    } else {
      console.error(`[WARN] Browser UI suite aborted after some steps: ${truncate(message, 2000)}`)
    }
  } finally {
    await cleanup()
    ctx.cleanup = null
  }
}

/**
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
async function readExistingFile(filePath) {
  try {
    const info = await readFile(filePath)
    return info.length >= 0
  } catch {
    return false
  }
}
