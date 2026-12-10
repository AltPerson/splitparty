import assert from 'node:assert/strict'
import console from 'node:console'
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { URL } from 'node:url'

const migrations = new URL('../../migrations/', import.meta.url)
const db = new DatabaseSync(':memory:')
const files = readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()
const next = files.indexOf('0016_room_capacity.sql')
for (const file of files.slice(0,next)) db.exec(readFileSync(new URL(file,migrations),'utf8'))
const query = (sql, ...args) => db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(({detail})=>detail)
const quotePayments = 'SELECT amount FROM payments WHERE room_id=? AND cancelled_at IS NULL AND from_participant_id=? AND to_participant_id=?'
const original = {
  currentList:query('SELECT * FROM expenses WHERE room_id=? ORDER BY created_at DESC,id DESC','room'),
  settlementAudit:query('SELECT round_id FROM settlement_audit WHERE room_id=? ORDER BY round_id LIMIT 100','room'),
  references:query('SELECT expense_id,participant_id FROM expense_participant_refs WHERE room_id=? ORDER BY expense_id,participant_id LIMIT 100','room'),
  quotePayments:query(quotePayments,'room','a','b'),
}
for (const file of files.slice(next)) db.exec(readFileSync(new URL(file,migrations),'utf8'))
const current = {
  currentList:query(`SELECT * FROM expenses WHERE room_id=? AND settlement_round_id IS NULL AND deleted_at IS NULL
    UNION ALL SELECT * FROM expenses WHERE room_id=? AND settlement_round_id IS NOT NULL ORDER BY created_at DESC,id DESC`,'room','room'),
  pending:query('SELECT * FROM expenses WHERE room_id=? AND settlement_round_id IS NULL AND deleted_at IS NULL ORDER BY created_at DESC,id DESC','room'),
  settlementAudit:query('SELECT round_id FROM settlement_audit WHERE room_id=? ORDER BY round_id LIMIT 100','room'),
  references:query('SELECT expense_id,participant_id FROM expense_participant_refs WHERE room_id=? ORDER BY participant_id,expense_id LIMIT 100','room'),
  scopedReferences:query('SELECT expense_id FROM expense_participant_refs WHERE room_id=? AND participant_id=?','room','person'),
  discovery:query(`SELECT r.id FROM rooms r LEFT JOIN room_cleanup c ON c.room_id=r.id
    WHERE r.purge_at<=unixepoch() AND (c.room_id IS NULL OR c.lease_until<=unixepoch())
    ORDER BY r.purge_at,r.id LIMIT 1`),
}
for (const plan of Object.values(current)) assert.ok(plan.some((detail)=>detail.includes('SEARCH')))
assert.ok(current.references.some((detail)=>detail.includes('PRIMARY KEY (room_id=?)')))
assert.ok(current.discovery.some((detail)=>detail.includes('rooms_due_for_purge')))
assert.ok(current.scopedReferences.some((detail)=>detail.includes('PRIMARY KEY (room_id=? AND participant_id=?)')))
assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
console.log(JSON.stringify({original,current},null,2))
db.close()
