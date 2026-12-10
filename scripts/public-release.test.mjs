import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { hasApprovedReview, requireApprovedMigrations, verifyTarget } from './public-release.mjs'

const account = 'a'.repeat(32)
const databaseId = '12345678-1234-1234-1234-123456789012'
const reviewedHead = 'c'.repeat(40)
const pull = { head: { sha: reviewedHead }, merged_at: '2026-12-10T19:00:00Z' }
const approval = {
  id: 1,
  user: { id: 39427362 },
  commit_id: reviewedHead,
  submitted_at: '2026-12-10T18:59:00Z',
  state: 'COMMENTED',
  body: `REVIEW_VERDICT: APPROVED\nHEAD_SHA: ${reviewedHead}\nBLOCKERS: 0`,
}

function approvedTarget() {
  const config = JSON.parse(readFileSync(new URL('../wrangler.public.example.jsonc', import.meta.url), 'utf8'))
  config.account_id = account
  config.d1_databases[0].database_id = databaseId
  config.d1_databases[0].database_name = 'splitparty-public'
  return config
}

describe('public release guards', () => {
  it('accepts the isolated Worker and production D1', () => {
    expect(() => verifyTarget(approvedTarget(), account, databaseId)).not.toThrow()
  })

  it.each([
    { property: 'name', value: 'staging' },
    { property: 'account_id', value: 'b'.repeat(32) },
    { property: 'routes', value: ['example.test/*'] },
    { property: 'preview_urls', value: true },
  ])('rejects unexpected $property', ({ property, value }) => {
    const config = approvedTarget()
    config[property] = value
    expect(() => verifyTarget(config, account, databaseId)).toThrow(/Worker or routing/)
  })

  it('rejects another D1 binding or a changed creation limit', () => {
    const config = approvedTarget()
    config.d1_databases[0].database_name = 'splitparty-staging'
    expect(() => verifyTarget(config, account, databaseId)).toThrow(/database binding/)
    const changedLimit = approvedTarget()
    changedLimit.vars.ROOM_DAILY_CREATION_LIMIT = '10'
    expect(() => verifyTarget(changedLimit, account, databaseId)).toThrow(/limit/)
  })

  it('blocks missing or stale migration approval', () => {
    const checked = 'a'.repeat(40)
    expect(() => requireApprovedMigrations(checked, checked)).not.toThrow()
    expect(() => requireApprovedMigrations('', checked)).toThrow(/migration tree/)
    expect(() => requireApprovedMigrations(checked, 'b'.repeat(40))).toThrow(/migration tree/)
  })
})

describe('production review evidence', () => {
  it('requires an exact-head approval before merge', () => {
    expect(hasApprovedReview(pull, [approval])).toBe(true)
    expect(hasApprovedReview(pull, [])).toBe(false)
    expect(hasApprovedReview(pull, [{ ...approval, commit_id: 'd'.repeat(40) }])).toBe(false)
    expect(hasApprovedReview(pull, [{ ...approval, submitted_at: '2026-12-10T19:01:00Z' }])).toBe(false)
    expect(hasApprovedReview(pull, [{ ...approval, user: { id: 1 } }])).toBe(false)
  })

  it('rejects a dismissed approval, blockers, or a newer request for changes', () => {
    expect(hasApprovedReview(pull, [{ ...approval, state: 'DISMISSED' }])).toBe(false)
    expect(hasApprovedReview(pull, [{ ...approval, body: approval.body.replace('BLOCKERS: 0', 'BLOCKERS: 1') }])).toBe(false)
    const changeRequest = { ...approval, id: 2, state: 'CHANGES_REQUESTED', body: '' }
    expect(hasApprovedReview(pull, [approval, changeRequest])).toBe(false)
  })
})
