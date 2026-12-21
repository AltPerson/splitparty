import assert from 'node:assert/strict'

const suites = ['--guest-retention-only', '--credential-cleanup-only', '--legacy-upgrade-only',
  '--lifecycle-only', '--calculator-only', '--capacity-only']
const reports = ['--reference-output', '--attempt-output']

// Reject a misspelled or competing selector before creating a database or binding a port.
export function identityMode(args, benchmarkPort) {
  const selectors = args.filter(arg => suites.includes(arg) || reports.includes(arg.split('=')[0]))
  assert.ok(selectors.length <= 1, 'Choose one identity mode')
  const [selector = 'default'] = selectors
  const [mode] = selector.split('=')
  const output = selector.slice(mode.length + 1)
  if (reports.includes(mode)) assert.ok(output.trim(), 'Missing output path')
  const allowed = new Set([selector])
  if (mode !== '--legacy-upgrade-only') allowed.add('--direct')
  if (mode === '--reference-output') {
    if (benchmarkPort !== undefined) {
      assert.ok(/^\d+$/.test(benchmarkPort) && Number(benchmarkPort) > 0 && Number(benchmarkPort) <= 65535, 'Invalid benchmark port')
    }
    for (const flag of ['--baseline', '--edit-probes', '--without-reference-index']) allowed.add(flag)
  }
  for (const arg of args) assert.ok(allowed.has(arg) && arg !== 'default', 'Unsupported identity option for ' + mode)
  return { mode, output }
}
