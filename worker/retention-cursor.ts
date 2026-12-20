const sliceSizes = { guest_sessions: 32, recovery_tokens: 32, guests: 16 } as const
type RetentionTable = keyof typeof sliceSizes

const cursorTable = (table: RetentionTable) => table === 'guests' ? 'guest_cleanup_cursor' : 'credential_cleanup_cursor'

export function advanceRetentionCursor(db: D1Database, table: RetentionTable) {
  // Seek on SQLite's integer rowid without indexing session renewal fields.
  // Freeze a sweep's ceiling so ongoing inserts cannot delay the wrap.
  // Reused rowids missed by this sweep are revisited on the next one.
  const cursor = cursorTable(table)
  return db.prepare(`INSERT INTO ${cursor} (kind, lower_rowid, upper_rowid, ceiling_rowid)
    SELECT ?1, cursor, COALESCE((SELECT MAX(rowid) FROM (
      SELECT rowid FROM ${table} WHERE rowid > cursor AND rowid <= ceiling ORDER BY rowid LIMIT ?2
    )), 0), ceiling
    FROM (SELECT COALESCE(upper_rowid, 0) AS cursor,
      CASE WHEN upper_rowid > 0 THEN ceiling_rowid ELSE COALESCE((SELECT MAX(rowid) FROM ${table}), 0) END AS ceiling
      FROM (SELECT 1) LEFT JOIN ${cursor} ON kind = ?1)
    WHERE cursor <> 0 OR ceiling <> 0
    ON CONFLICT (kind) DO UPDATE SET lower_rowid = excluded.lower_rowid, upper_rowid = excluded.upper_rowid,
      ceiling_rowid = excluded.ceiling_rowid`)
    .bind(table, sliceSizes[table])
}

export const retentionRange = (table: RetentionTable) => `
  rowid > (SELECT lower_rowid FROM ${cursorTable(table)} WHERE kind = ?1)
  AND rowid <= (SELECT upper_rowid FROM ${cursorTable(table)} WHERE kind = ?1)`
