// Run with the same normal build and Playwright package as run.mjs.
import assert from 'node:assert/strict'
import console from 'node:console'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { supervise } from './lifecycle.mjs'

const output = mkdtempSync(join(tmpdir(), 'splitparty-check-lifecycle-'))
try {
  for (const phase of ['setup', 'readiness', 'scenario']) {
    const { signal } = new globalThis.AbortController()
    const { report, pendingState } = await supervise('interaction-states.playwright.js',
      join(output, phase), signal, { [phase]: 1 })
    assert.equal(report.status, 'FAIL')
    assert.equal(report.phase, phase)
    assert.equal(report.failure, 'Phase timed out')
    assert.equal(report.cleanupFailure, undefined)
    assert.equal(pendingState, undefined)
    assert.ok(report.timings[phase] >= 0 && report.timings.teardown >= 0)
    console.log('PASS timeout and cleanup', phase, report.timings)
  }

  const { report, pendingState } = await supervise('disconnect-probe.js',
    join(output, 'disconnect'), new globalThis.AbortController().signal)
  assert.equal(report.status, 'FAIL')
  assert.equal(report.phase, 'teardown')
  assert.equal(report.unhandledRejections, 1)
  assert.equal(report.pageErrors, 0)
  assert.equal(report.cleanupFailure, undefined)
  assert.equal(pendingState, undefined)
  console.log('PASS rejection during browser disconnect')
} finally {
  rmSync(output, { recursive: true, force: true })
}
