import assert from 'node:assert/strict'
import { test } from 'node:test'
import { identityMode } from './mode.mjs'

test('selects one identity suite and preserves report paths and modifiers', () => {
  assert.equal(identityMode([]).mode, 'default')
  assert.equal(identityMode(['--direct', '--calculator-only']).mode, '--calculator-only')
  assert.deepEqual(identityMode(['--budget-output=a=b', '--selection-sizes', '--all-fixtures']),
    { mode: '--budget-output', output: 'a=b' })
})

test('invalid selections cannot silently run the default or a different suite', () => {
  for (const args of [['--calclator-only'], ['--direct', '--legacy-upgrade-only'], ['--reference-output='],
    ['--small-fixtures'], ['--guest-retention-only', '--credential-cleanup-only'], ['--attempt-output=x', '--capacity-only']]) {
    assert.throws(() => identityMode(args))
  }
})
