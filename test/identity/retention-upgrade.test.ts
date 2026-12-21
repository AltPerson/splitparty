import { DatabaseSync } from 'node:sqlite'
import { readFileSync, readdirSync } from 'node:fs'
import { expect, it } from 'vitest'
import { accessExpiry, activeSession, legacyRecoverySeconds, sessionIdleSeconds } from '../../worker/cleanup/retention-policy'

it('applies migration 0040 to populated 0039 without overwriting old room or credential dates', () => {
  const db = new DatabaseSync(':memory:')
  const cutover = 1_800_000_000
  const day = 86_400
  const activeHash = 'a'.repeat(64)
  let now = cutover
  db.function('unixepoch', () => now)
  db.exec('PRAGMA foreign_keys=ON')
  const migrations = readdirSync('migrations').filter(name => name.endsWith('.sql') && name <= '0040_guest_retention.sql').sort()
  const upgrade = migrations.pop()
  expect(upgrade).toBe('0040_guest_retention.sql')
  try {
    for (const name of migrations) db.exec(readFileSync('migrations/' + name, 'utf8'))
    db.prepare('INSERT INTO guests VALUES (?,?)').run('guest', cutover - 70 * day)
    db.prepare('INSERT INTO rooms (id,organizer_guest_id,name,created_at) VALUES (?,?,?,?)')
      .run('room', 'guest', 'Live at cutover', cutover - day + 5)
    const session = db.prepare(`INSERT INTO guest_sessions (token_hash,guest_id,created_at,idle_expires_at,absolute_expires_at)
      VALUES (?,'guest',?,?,?)`)
    session.run(activeHash, cutover - 70 * day, cutover + 20 * day, cutover + 20 * day)
    session.run('b'.repeat(64), cutover - 89 * day, cutover - 1, cutover + day)
    const link = db.prepare(`INSERT INTO recovery_tokens (token_hash,guest_id,created_at,expires_at)
      VALUES (?,'guest',?,?)`)
    link.run('c'.repeat(64), cutover - day, cutover + 89 * day)
    const snapshot = () => ['rooms', 'guest_sessions', 'recovery_tokens'].map(table =>
      db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all())
    const before = snapshot()
    db.exec(readFileSync('migrations/' + upgrade, 'utf8'))
    expect(snapshot()).toEqual(before)
    const priorStatement = db.prepare(`SELECT token_hash FROM guest_sessions WHERE revoked_at IS NULL
      AND idle_expires_at>unixepoch() AND absolute_expires_at>unixepoch()`)
    expect(priorStatement.all()).toEqual([{ token_hash: activeHash }])
    const live = db.prepare(`SELECT token_hash FROM guest_sessions WHERE ${activeSession('guest_sessions')}`)
    const recovery = db.prepare(`SELECT ${accessExpiry('recovery_tokens')} AS expiry FROM recovery_tokens`)
    expect(live.all()).toEqual([{ token_hash: activeHash }])
    expect(recovery.get()).toEqual({ expiry: cutover + legacyRecoverySeconds })
    now += sessionIdleSeconds - 1
    expect(live.all()).toEqual([{ token_hash: activeHash }])
    now++
    expect(live.all()).toEqual([])
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally {
    db.close()
  }
})
