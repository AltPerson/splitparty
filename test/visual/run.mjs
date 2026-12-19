// Local browser acceptance. Run npm run build first, then node test/visual/run.mjs [scenario ...].
import assert from 'node:assert/strict'
import console from 'node:console'
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { supervise } from './lifecycle.mjs'

const visual = fileURLToPath(new URL('.', import.meta.url))
const requested = new Set(process.argv.slice(2))
const smoke = 'api-expense-smoke'
if (process.env.GITHUB_EVENT_NAME === 'pull_request') {
  assert.ok(requested.size === 1 && requested.has(smoke), 'Expected only the PR smoke scenario')
}
const all = readdirSync(visual).filter(file => file.endsWith('.playwright.js')).sort()
const scenarios = all.filter(file => !requested.size || requested.has(file.split('.')[0]))
assert.ok(scenarios.length && (!requested.size || scenarios.length === requested.size), 'Unknown scenario name')
const output = mkdtempSync(join(tmpdir(), 'splitparty-visual-'))
const results = []
const pending = new Set()
const stop = new globalThis.AbortController()
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    process.exitCode = 1
    stop.abort()
  })
}

console.log('Local visual results:', output)
for (const file of scenarios) {
  if (stop.signal.aborted) break
  const started = Date.now()
  const name = file.split('.')[0]
  const dir = join(output, name)
  const { report, pendingState } = await supervise(file, dir, stop.signal)
  if (pendingState) pending.add(pendingState)
  if (name === smoke && report.status === 'PASS' && report.result !== true) {
    report.status = 'FAIL'
    report.phase = 'scenario'
    report.failure = 'Missing expense verification'
  }
  if (report.status === 'FAIL') process.exitCode = 1
  report.artifacts = existsSync(dir)
    ? readdirSync(dir).filter(path => /^[\w-]+\.png$/.test(path)).sort().map(path => name + '/' + path)
    : []
  report.ms = Date.now() - started
  results.push(report)
  writeFileSync(join(output, 'results.json'), JSON.stringify(results, null, 2))
  if (name === smoke) {
    console.log('Browser timings (ms)', { ...report.timings, launchWithinReadiness: report.browserLaunchMs })
    if (report.failure) console.log(report.phase, report.failure)
  }
  console.log(report.status, file)
}
if (pending.size) {
  writeFileSync(join(output, 'cleanup-pending.json'), JSON.stringify([...pending], null, 2))
  console.warn('Unconfirmed cleanup. Check cleanup-pending.json before removing temporary state.')
  // A failed shutdown may still hold a socket or child handle after the deadline.
  process.exit(1)
}
