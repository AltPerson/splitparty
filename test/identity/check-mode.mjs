import assert from 'node:assert/strict'
import { test } from 'node:test'
import { identityMode } from './mode.mjs'

test('selects one identity suite and preserves report paths and modifiers', () => {
  assert.equal(identityMode([]).mode, 'default')
  assert.equal(identityMode(['--direct', '--calculator-only']).mode, '--calculator-only')
  assert.deepEqual(identityMode(['--reference-output=a=b', '--edit-probes', '--baseline']),
    { mode: '--reference-output', output: 'a=b' })
})

test('invalid selections cannot silently run the default or a different suite', () => {
  for (const args of [['--credential-cleanup-onyl'], ['--calclator-only'], ['--direct', '--legacy-upgrade-only'], ['--reference-output='],
    ['--baseline'], ['--attempt-output=x', '--edit-probes'],
    ['--small-fixtures'], ['--guest-retention-only', '--credential-cleanup-only'], ['--attempt-output=x', '--capacity-only']]) {
    assert.throws(() => identityMode(args))
  }
})

test('validates a benchmark port before starting its fixture', () => {
  for (const port of ['0', '65536', 'abc', '1.5']) assert.throws(() => identityMode(['--reference-output=x'], port))
  assert.equal(identityMode(['--reference-output=x', '--baseline'], '8845').mode, '--reference-output')
})

test('rejects the retired index comparison before creating a reference fixture', () => {
  assert.throws(() => identityMode(['--reference-output=x', '--without-reference-index']), /Unsupported identity option/)
})

test('rejects retired quota experiments and their modifiers before setup', () => {
  for (const option of ['--budget-output=x', '--small-fixtures', '--coordinated', '--probe-freshness',
    '--paired-refresh', '--selection-sizes', '--all-fixtures', '--cadence=burst', '--business-only', '--reuse', '--history-visit']) {
    assert.throws(() => identityMode([option]))
    assert.throws(() => identityMode(['--reference-output=x', option]))
  }
})
