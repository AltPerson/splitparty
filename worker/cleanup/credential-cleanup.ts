import { advanceRetentionCursor, retentionRange } from './retention-cursor'
import { accessExpiry, sessionExpiry, retentionGraceSeconds } from './retention-policy'

const tables = ['guest_sessions', 'recovery_tokens'] as const
const terminalAt = {
  guest_sessions: `MIN((${sessionExpiry('guest_sessions')}), COALESCE(revoked_at, idle_expires_at))`,
  recovery_tokens: `MIN((${accessExpiry('recovery_tokens')}), COALESCE(consumed_at, revoked_at, expires_at))`,
}

function deleteExpired(db: D1Database, table: typeof tables[number]) {
  return db.prepare(`DELETE FROM ${table}
    WHERE ${retentionRange(table)}
      AND (${terminalAt[table]}) <= unixepoch() - ?2`)
    .bind(table, retentionGraceSeconds)
}

export async function cleanupExpiredCredentials(db: D1Database) {
  // D1 batches run as one transaction. The scan bounds, deletes and cursor
  // advancement commit together, or the next scheduled run retries the range.
  const [, sessions, , recovery] = await db.batch(tables.flatMap(table => [
    advanceRetentionCursor(db, table), deleteExpired(db, table),
  ]))
  return { sessions: sessions.meta.changes, recovery: recovery.meta.changes }
}
