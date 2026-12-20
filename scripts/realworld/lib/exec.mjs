// @ts-check
// Safe, argument-array process execution with bounded captured output.

import { spawn } from 'node:child_process'

/**
 * @typedef {Object} CommandResult
 * @property {string} command
 * @property {string[]} args
 * @property {number | null} code
 * @property {string | null} signal
 * @property {string} stdout
 * @property {string} stderr
 * @property {number} durationMs
 * @property {boolean} timedOut
 * @property {boolean} overflow
 * @property {Error | null} error
 */

/**
 * Run one executable without a shell and capture stdout/stderr.
 * @param {string} command
 * @param {string[]} args
 * @param {{
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   timeoutMs?: number,
 *   maxBufferBytes?: number,
 * }} [options]
 * @returns {Promise<CommandResult>}
 */
export function runCommand(command, args, options = {}) {
  const { cwd, env, timeoutMs = 10 * 60 * 1000, maxBufferBytes = 64 * 1024 * 1024 } = options
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    /** @type {Buffer[]} */
    const stdoutChunks = []
    /** @type {Buffer[]} */
    const stderrChunks = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let timedOut = false
    let overflow = false
    /** @type {Error | null} */
    let spawnError = null
    let settled = false

    /**
     * @param {number | null} code
     * @param {string | null} signal
     */
    const finish = (code, signal) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      resolve({
        command,
        args: [...args],
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        durationMs: Date.now() - startedAt,
        timedOut,
        overflow,
        error: spawnError,
      })
    }

    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)

    child.stdout?.on('data', (chunk) => {
      stdoutBytes += chunk.length
      if (stdoutBytes <= maxBufferBytes) {
        stdoutChunks.push(chunk)
      } else {
        overflow = true
        child.kill()
      }
    })
    child.stderr?.on('data', (chunk) => {
      stderrBytes += chunk.length
      if (stderrBytes <= maxBufferBytes) {
        stderrChunks.push(chunk)
      } else {
        overflow = true
        child.kill()
      }
    })
    child.on('error', (error) => {
      spawnError = error instanceof Error ? error : new Error(String(error))
      finish(null, null)
    })
    child.on('close', (code, signal) => {
      finish(code, signal)
    })
  })
}
