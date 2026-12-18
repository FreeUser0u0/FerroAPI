// @ts-check
import { execFile } from 'node:child_process'

/**
 * Result of running an external command.
 * @typedef {object} ProcessResult
 * @property {boolean} ok True when the process exited with code 0.
 * @property {number | null} exitCode Numeric exit code, or null when unavailable.
 * @property {string} stdout Captured standard output.
 * @property {string} stderr Captured standard error.
 * @property {Error | null} error Spawn or exit error, if any.
 */

/**
 * Run an executable without a shell and capture its output.
 * Non-zero exits and spawn failures resolve with `ok: false`.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number }} [options]
 * @returns {Promise<ProcessResult>}
 */
export function runProcess(command, args, options = {}) {
  /** @type {import('node:child_process').ExecFileOptionsWithStringEncoding} */
  const execOptions = {
    cwd: options.cwd,
    timeout: options.timeoutMs,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'utf8',
  }

  return new Promise((resolve) => {
    execFile(command, args, execOptions, (error, stdout, stderr) => {
      resolve({
        ok: error === null,
        exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : null,
        stdout,
        stderr,
        error,
      })
    })
  })
}
