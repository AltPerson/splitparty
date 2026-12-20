import assert from 'node:assert/strict'

const suites = ['--guest-retention-only', '--credential-cleanup-only', '--legacy-upgrade-only',
  '--lifecycle-only', '--calculator-only', '--capacity-only']
const reports = ['--reference-output', '--budget-output', '--attempt-output']
const budgetFlags = ['--small-fixtures', '--reuse', '--business-only', '--selection-sizes', '--all-fixtures',
  '--coordinated', '--paired-refresh', '--probe-freshness', '--history-visit', '--without-reference-index']

// Reject a misspelled or competing selector before creating a database or binding a port.
export function identityMode(args, benchmarkPort) {
  const selectors = args.filter(arg => suites.includes(arg) || reports.includes(arg.split('=')[0]))
  assert.ok(selectors.length <= 1, 'Choose one identity mode')
  assert.ok(args.filter(arg => arg.startsWith('--cadence=')).length <= 1, 'Choose one budget cadence')
  const [selector = 'default'] = selectors
  const [mode] = selector.split('=')
  const output = selector.slice(mode.length + 1)
  if (reports.includes(mode)) assert.ok(output.trim(), 'Missing output path')
  if (mode === '--reference-output' || mode === '--budget-output') {
    if (benchmarkPort !== undefined) {
      assert.ok(/^\d+$/.test(benchmarkPort) && Number(benchmarkPort) > 0 && Number(benchmarkPort) <= 65535, 'Invalid benchmark port')
    }
  }
  const allowed = new Set([selector])
  if (mode !== '--legacy-upgrade-only') allowed.add('--direct')
  if (mode === '--budget-output') {
    if (args.includes('--probe-freshness')) {
      assert.ok(args.includes('--paired-refresh'), '--probe-freshness requires --paired-refresh')
    }
    if (args.includes('--small-fixtures')) {
      assert.ok(!args.includes('--selection-sizes') && !args.includes('--all-fixtures'),
        '--small-fixtures conflicts with --selection-sizes and --all-fixtures')
    }
    for (const flag of budgetFlags) allowed.add(flag)
    for (const cadence of ['burst', 'paused', 'split']) allowed.add('--cadence=' + cadence)
  }
  if (mode === '--reference-output') {
    for (const flag of ['--baseline', '--edit-probes', '--without-reference-index']) allowed.add(flag)
  }
  for (const arg of args) assert.ok(allowed.has(arg) && arg !== 'default', 'Unsupported identity option for ' + mode)
  return { mode, output }
}
