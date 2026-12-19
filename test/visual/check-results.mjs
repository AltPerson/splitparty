// Offline report contract. Real browser checks use run.mjs.
import assert from 'node:assert/strict'
import { safeResult, failureLocation } from './results.mjs'

const measured = { focus: 3.2, pickerName: 4.7, pickerCheck: 5, selection: 4 }
assert.deepEqual(safeResult({ measured, keyboard: true, viewports: [320, 390], problems: [] }),
  { measured, keyboard: true, viewports: [320, 390], problems: [] })
assert.deepEqual(safeResult({
  traffic: [{ method: 'POST', path: '/api/rooms/private', calls: 2, reads: 0 }],
  workerRequests: [['GET', '/api/rooms/private', false]],
  token: 1234, name: 'private', link: 'https://example.org', unknown: { reads: 1 },
}), { traffic: [{ method: 'POST', calls: 2, reads: 0 }], workerRequests: [['GET', null, false]] })
assert.equal(safeResult(undefined), undefined)
assert.equal(safeResult('private'), undefined)
assert.equal(failureLocation(null, 'demo.playwright.js'), undefined)
assert.equal(failureLocation({ stack: 'Error: private\n    at /secret/demo.playwright.js:21:8' },
  'demo.playwright.js'), 'demo.playwright.js:21:8')

const membership = {
  createLostReceipt: 'PASS', joinLostReceipt: 'PASS', durableReadRetry: 'PASS', staleWakeCancellation: 'PASS',
  coalescedWake: 'PASS', identitySwitch: 'PASS', lateCreate: 'PASS', createReadRetry: 'PASS',
}
assert.deepEqual(safeResult(membership), membership)

const sync = ['SP-001 claimed profile retry · payer · kicked', 'SP-009 expense', 'SP-009 settlement']
assert.deepEqual(safeResult(sync), sync)
const calculations = ['No balance entry in an empty room', 'Deleted room and unrelated session reject the hint']
assert.deepEqual(safeResult(calculations), calculations)
const screens = ['home', 'Люди', 'people with departed member at 200%']
assert.deepEqual(safeResult({ screens }), { screens })

const history = [
  { label: 'cold settled history', gets: 1, hint: null, sealed: 1 },
  { label: 'settled reconnect', gets: 1, hint: 1, sealed: 1 },
]
assert.deepEqual(safeResult(history), history)
const retries = ['finalized', 'deleted', 'revoked', 'pending', 'impact'].map(scenario => ({
  scenario, detailReadsIncludingFailures: 2, retryDetailReads: 1, retryTotalGets: 3, writes: 0,
}))
assert.deepEqual(safeResult(retries), retries)
const costs = [
  { phase: 'invite', conditional: false, status: 200, calls: 2, resultBytes: 240, dbBytes: null },
  { phase: 'leave-warm', conditional: true, status: 200, session: { reads: 1, writes: 0, changes: 0 } },
  { phase: 'overlap', actor: 'owner tab', elapsed: 3.5, diagnostics: [{ reads: 2, returned: 1 }] },
]
assert.deepEqual(safeResult(costs), costs)

assert.deepEqual(safeResult({
  label: 'Alice', phase: 'invite?token=private', scenario: 'pending private', actor: 'Bob',
  message: 'private', retryPaths: ['/api/rooms/private'], screens: ['home', 'Alice'],
  traffic: [{ path: '/api/rooms/private', conditional: false, token: 'secret' }],
}), { screens: ['home', null], traffic: [{ conditional: false }] })
const privateLabels = ['SP-009 expense private', 'SP-001 claimed profile retry · payer · Alice', 'PASS: secret']
assert.deepEqual(safeResult(privateLabels), [null, null, null])
assert.equal(failureLocation({ stack: 'Error: private\n    at startWorker (file:///secret/scenario.mjs:64:7)' },
  'demo.playwright.js'), 'scenario.mjs:64:7')
assert.equal(failureLocation({ stack: 'Error: private\n    at check (file:///secret/room-fixture.mjs:6:3)\n    at demo.playwright.js:52:5' },
  'demo.playwright.js'), 'demo.playwright.js:52:5')
