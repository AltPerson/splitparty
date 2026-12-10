import { describe, expect, it } from 'vitest'
import { checkSchema, pendingMigrations } from './public-migrations.mjs'

const first = '0001_rooms.sql'
const second = '0002_room_currency.sql'
const source = [first, second]

describe('production migration history', () => {
  it('returns only the unapplied suffix', () => {
    expect(pendingMigrations(source, [first])).toEqual([second])
    expect(pendingMigrations(source, source)).toEqual([])
  })

  it('rejects reordered, unfamiliar, duplicate-numbered or malformed migrations', () => {
    expect(() => pendingMigrations(source, [second])).toThrow(/ordered prefix/)
    expect(() => pendingMigrations(source, [...source, '0003_unknown.sql'])).toThrow(/ordered prefix/)
    expect(() => pendingMigrations([...source, '0002_extra.sql'], [first])).toThrow(/ordered prefix/)
    expect(() => pendingMigrations([...source, 'manual.sql'], [first])).toThrow(/ordered prefix/)
  })
})

describe('production schema verification', () => {
  const startingSql = 'CREATE TABLE rooms (id TEXT PRIMARY KEY)'
  const currencySql = "ALTER TABLE rooms ADD COLUMN currency TEXT NOT NULL DEFAULT 'UAH'"
  const before = [{ type: 'table', name: 'rooms', tbl_name: 'rooms', sql: startingSql }]
  const after = [{
    ...before[0],
    sql: "CREATE TABLE rooms (id TEXT PRIMARY KEY, currency TEXT NOT NULL DEFAULT 'UAH')",
  }]

  it('compares the actual schema to the applied migration prefix', () => {
    expect(() => checkSchema([startingSql], before)).not.toThrow()
    expect(() => checkSchema([startingSql, currencySql], after)).not.toThrow()
    expect(() => checkSchema([startingSql, currencySql], before)).toThrow(/schema differs/)
    expect(() => checkSchema([startingSql], after)).toThrow(/schema differs/)
  })
})
