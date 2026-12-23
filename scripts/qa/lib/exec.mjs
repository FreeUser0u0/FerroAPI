// @ts-check
// Safe process helpers for the QA harness. Never uses a shell for CLI/ferro
// calls; pnpm is invoked through cmd.exe on Windows because Node cannot spawn
// .cmd shims directly without a shell.

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCommand } from '../../realworld/lib/exec.mjs'

/**
 * Resolve the repository root from a module URL inside `scripts/qa/`.
 * @param {string} metaUrl
 * @returns {string}
 */
export function repoRootFrom(metaUrl) {
  return path.resolve(path.dirname(fileURLToPath(metaUrl)), '..', '..')
}

/**
 * @param {string} value
 * @returns {string}
 */
function quoteWindowsArg(value) {
  if (value === '' || /[\s"&|<>^]/.test(value)) {
    return `"${value.replace(/"/g, '\\"')}"`
  }
  return value
}

/**
 * @param {string} command
 * @param {string[]} args
 * @returns {string}
 */
export function formatCommand(command, args) {
  return [command, ...args].map((part) => (/[\s"]/.test(part) ? `"${part}"` : part)).join(' ')
}

/**
 * Run pnpm from the repository root on Windows or POSIX.
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number, maxBufferBytes?: number }} [options]
 */
export function runPnpm(args, options = {}) {
  if (process.platform === 'win32') {
    const line = `pnpm ${args.map(quoteWindowsArg).join(' ')}`
    return runCommand(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], options)
  }
  return runCommand('pnpm', args, options)
}

/**
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number, maxBufferBytes?: number }} [options]
 */
export function runCargo(args, options = {}) {
  return runCommand('cargo', args, options)
}

/**
 * @param {string} exe
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number, maxBufferBytes?: number }} [options]
 */
export function runFerro(exe, args, options = {}) {
  return runCommand(exe, args, options)
}

/**
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number, maxBufferBytes?: number }} [options]
 */
export function runNode(args, options = {}) {
  return runCommand(process.execPath, args, options)
}

/**
 * @param {string} cwd
 * @param {string[]} args
 */
export async function runGit(cwd, args) {
  return runCommand('git', args, { cwd, timeoutMs: 30_000 })
}

/**
 * Capture the repository state before and after a QA run.
 * @param {string} repo
 */
export async function gitSnapshot(repo) {
  const [status, diffStat, branch, head] = await Promise.all([
    runGit(repo, ['status', '--short']),
    runGit(repo, ['diff', '--stat']),
    runGit(repo, ['branch', '--show-current']),
    runGit(repo, ['rev-parse', '--short', 'HEAD']),
  ])
  return {
    branch: branch.stdout.trim(),
    head: head.stdout.trim(),
    status: status.stdout.trim(),
    diffStat: diffStat.stdout.trim(),
  }
}
