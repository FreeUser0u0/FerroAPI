// @ts-check
// QA report collection: every step records its command, exit code, duration
// and attempts. Writes JSON and Markdown outside the repository.

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

/**
 * @typedef {Object} StepResult
 * @property {string} id
 * @property {string} suite
 * @property {string} title
 * @property {'pass' | 'fail' | 'skip'} status
 * @property {string | null} command
 * @property {number | null} exitCode
 * @property {number} durationMs
 * @property {number} attempts
 * @property {boolean} flaky
 * @property {string | null} detail
 * @property {string | null} error
 * @property {string | null} skippedReason
 * @property {string | null} evidence
 */

/**
 * @param {string} value
 * @param {number} max
 * @returns {string}
 */
export function truncate(value, max = 8000) {
  if (value.length <= max) {
    return value
  }
  return `${value.slice(0, max)}\n... [truncated ${value.length - max} chars]`
}

export class QaReport {
  /**
   * @param {{ repo: string, outDir: string, gitBefore: unknown }} options
   */
  constructor(options) {
    this.repo = options.repo
    this.outDir = options.outDir
    this.gitBefore = options.gitBefore
    this.gitAfter = null
    this.startedAt = new Date().toISOString()
    this.finishedAt = null
    /** @type {StepResult[]} */
    this.steps = []
  }

  /**
   * @param {Partial<StepResult> & Pick<StepResult, 'id' | 'suite' | 'title' | 'status'>} step
   */
  addStep(step) {
    const result = {
      id: step.id,
      suite: step.suite,
      title: step.title,
      status: step.status,
      command: step.command ?? null,
      exitCode: step.exitCode ?? null,
      durationMs: step.durationMs ?? 0,
      attempts: step.attempts ?? 1,
      flaky: step.flaky ?? false,
      detail: step.detail ?? null,
      error: step.error ?? null,
      skippedReason: step.skippedReason ?? null,
      evidence: step.evidence ?? null,
    }
    this.steps.push(result)
    const icon = result.status === 'pass' ? 'PASS' : result.status === 'fail' ? 'FAIL' : 'SKIP'
    const retry = result.flaky ? ` (flaky, ${result.attempts} attempts)` : ''
    console.log(`[${icon}] ${result.id}${retry} - ${result.title}`)
    if (result.status === 'fail' && result.error) {
      console.log(`       ${result.error.split('\n')[0]}`)
    }
    if (result.status === 'skip' && result.skippedReason) {
      console.log(`       ${result.skippedReason}`)
    }
    return result
  }

  /**
   * @param {unknown} gitAfter
   */
  finish(gitAfter) {
    this.gitAfter = gitAfter
    this.finishedAt = new Date().toISOString()
  }

  summary() {
    const counts = { pass: 0, fail: 0, skip: 0 }
    for (const step of this.steps) {
      counts[step.status] += 1
    }
    return {
      total: this.steps.length,
      ...counts,
      flaky: this.steps.filter((step) => step.flaky).length,
    }
  }

  toJson() {
    const summary = this.summary()
    return {
      schemaVersion: 1,
      tool: 'ferroapi-qa',
      repo: this.repo,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      summary,
      exitCode: summary.fail > 0 ? 1 : 0,
      notes: [
        'Installer lifecycle checks (smoke:installer) are never run by this harness.',
        summary.skip > 0
          ? `${summary.skip} step(s) were skipped; see skippedReason in steps.`
          : null,
      ].filter(Boolean),
      gitBefore: this.gitBefore,
      gitAfter: this.gitAfter,
      steps: this.steps,
    }
  }

  toMarkdown() {
    const summary = this.summary()
    const lines = []
    lines.push('# FerroAPI QA report')
    lines.push('')
    lines.push(`- Repo: \`${this.repo}\``)
    lines.push(`- Started: ${this.startedAt}`)
    lines.push(`- Finished: ${this.finishedAt}`)
    lines.push(
      `- Summary: ${summary.pass} passed, ${summary.fail} failed, ${summary.skip} skipped (${summary.total} total, ${summary.flaky} flaky)`,
    )
    lines.push(`- Exit code: ${summary.fail > 0 ? 1 : 0}`)
    lines.push('- Installer lifecycle checks (`smoke:installer`) are never run by this harness.')
    lines.push('')
    lines.push('| Step | Suite | Status | Duration | Attempts | Exit | Command |')
    lines.push('| --- | --- | --- | ---: | ---: | ---: | --- |')
    for (const step of this.steps) {
      const status = step.status === 'pass' ? 'PASS' : step.status === 'fail' ? 'FAIL' : 'SKIP'
      const attempts = step.flaky ? `${step.attempts} (flaky)` : String(step.attempts)
      const command = step.command ? `\`${step.command.replace(/\|/g, '\\|')}\`` : ''
      lines.push(
        `| ${step.id} | ${step.suite} | ${status} | ${Math.round(step.durationMs)} ms | ${attempts} | ${step.exitCode ?? ''} | ${command} |`,
      )
    }
    lines.push('')
    lines.push('## Step details')
    lines.push('')
    for (const step of this.steps) {
      lines.push(`### ${step.id} - ${step.status.toUpperCase()}`)
      lines.push('')
      lines.push(step.title)
      if (step.command) {
        lines.push(`Command: \`${step.command}\``)
      }
      if (step.skippedReason) {
        lines.push(`Skipped: ${step.skippedReason}`)
      }
      if (step.detail) {
        lines.push('')
        lines.push(step.detail)
      }
      if (step.error) {
        lines.push('')
        lines.push('```text')
        lines.push(truncate(step.error, 4000))
        lines.push('```')
      }
      if (step.evidence) {
        lines.push('')
        lines.push(`Evidence: ${step.evidence}`)
      }
      lines.push('')
    }
    lines.push('## Git state')
    lines.push('')
    lines.push('Before:')
    lines.push('```text')
    lines.push(JSON.stringify(this.gitBefore, null, 2))
    lines.push('```')
    lines.push('')
    lines.push('After:')
    lines.push('```text')
    lines.push(JSON.stringify(this.gitAfter, null, 2))
    lines.push('```')
    lines.push('')
    return lines.join('\n')
  }

  async write() {
    await mkdir(this.outDir, { recursive: true })
    const jsonPath = path.join(this.outDir, 'qa-report.json')
    const markdownPath = path.join(this.outDir, 'qa-report.md')
    await writeFile(jsonPath, `${JSON.stringify(this.toJson(), null, 2)}\n`, 'utf8')
    await writeFile(markdownPath, this.toMarkdown(), 'utf8')
    return { jsonPath, markdownPath }
  }
}

/**
 * Collects assertion failures for one step without throwing at the first one.
 */
export class Checker {
  constructor() {
    /** @type {string[]} */
    this.failures = []
    /** @type {Record<string, unknown>} */
    this.facts = {}
  }

  /**
   * @param {unknown} condition
   * @param {string} message
   */
  check(condition, message) {
    if (!condition) {
      this.failures.push(message)
    }
    return Boolean(condition)
  }

  /**
   * @param {unknown} actual
   * @param {unknown} expected
   * @param {string} message
   */
  equal(actual, expected, message) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected)
    if (!ok) {
      this.failures.push(
        `${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`,
      )
    }
    return ok
  }

  /**
   * @param {string} name
   * @param {unknown} value
   */
  fact(name, value) {
    this.facts[name] = value
  }

  /**
   * @returns {string | null}
   */
  errorText() {
    return this.failures.length > 0 ? this.failures.join('\n') : null
  }
}
