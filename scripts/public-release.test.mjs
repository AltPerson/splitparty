import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { requireApprovedMigrations, verifyTarget } from './public-release.mjs'

const account = 'a'.repeat(32)
const databaseId = '12345678-1234-1234-1234-123456789012'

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
