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
