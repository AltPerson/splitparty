import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'

const output = []
const migrations = readdirSync('migrations').filter(name => name.endsWith('.sql')).sort()
for (const dayFirst of [false, true]) {
  const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: 'allowance', modules: true, script: 'export default {fetch(){return new Response()}}',
    compatibilityDate: '2026-11-23', d1Databases: { DB: 'allowance' },
  }] }))
  try {
    const db = await mf.getD1Database('DB', 'allowance')
    const prepare = (sql, ...values) => db.prepare(sql).bind(...values)
    const execute = (sql) => db.batch(unstable_splitSqlQuery(sql).map(query => db.prepare(query)))
    const totals = results => ({
      reads: results.reduce((sum, row) => sum + row.meta.rows_read, 0),
      writes: results.reduce((sum, row) => sum + row.meta.rows_written, 0),
      bytes: results.at(-1).meta.size_after,
    })
    for (const name of migrations) await execute(readFileSync('migrations/' + name, 'utf8'))
    const day = await db.prepare('SELECT unixepoch()/86400 AS day').first('day')
    const guests = Array.from({ length: 512 }, (_, index) => 'guest-' + String(index).padStart(4, '0'))
    for (let i = 0; i < guests.length; i += 32) {
      await db.batch(guests.slice(i, i + 32).flatMap((id, j) => [
        prepare('INSERT INTO guests VALUES (?,unixepoch())', id),
        prepare('INSERT INTO room_use_days VALUES (?,?)', id, day - ((i + j) % 3)),
      ]))
    }
    await execute("INSERT INTO guests VALUES ('owner',unixepoch()),('unused',unixepoch())")
    const snapshot = () => db.prepare('SELECT guest_id,utc_day FROM room_use_days ORDER BY guest_id,utc_day').all()
    const original = (await snapshot()).results
    let migration
    if (dayFirst) {
      const { results: triggers } = await db.prepare(
        "SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND instr(lower(sql),'room_use_days')>0").all()
      assert.deepEqual(triggers.map(t => t.name).sort(), ['record_room_first_use', 'used_allowance_blocks_new_room'])
      migration = totals(await db.batch([
        db.prepare('CREATE TABLE room_use_copy (guest_id TEXT NOT NULL REFERENCES guests(id), utc_day INTEGER NOT NULL, PRIMARY KEY (utc_day, guest_id)) STRICT, WITHOUT ROWID'),
        db.prepare('INSERT INTO room_use_copy SELECT guest_id,utc_day FROM room_use_days'),
        ...triggers.map(t => db.prepare('DROP TRIGGER ' + t.name)),
        db.prepare('DROP TABLE room_use_days'),
        db.prepare('ALTER TABLE room_use_copy RENAME TO room_use_days'),
        ...triggers.map(t => db.prepare(t.sql)),
      ]))
    }
    assert.deepEqual((await snapshot()).results, original)
    const room = id => prepare('INSERT INTO rooms (id,organizer_guest_id,name,created_at) VALUES (?,?,?,unixepoch())', id, id, id)
    await room('owner').run()
    const first = totals([await db.prepare("UPDATE rooms SET name='Changed' WHERE id='owner'").run()])
    const duplicate = totals([await db.prepare("UPDATE rooms SET name='Changed' WHERE id='owner'").run()])
    const used = "SELECT count(*) AS n FROM room_use_days WHERE guest_id='owner' AND utc_day=unixepoch()/86400"
    assert.equal(await db.prepare(used).first('n'), 1)
    await db.prepare("UPDATE rooms SET deleted_at=unixepoch(), first_used_at=first_used_at WHERE id='owner'").run()
    await assert.rejects(prepare("INSERT INTO rooms (id,organizer_guest_id,name,created_at) VALUES ('second','owner','second',unixepoch())").run(), /room_day_used/)
    const allowance = totals([await db.prepare(used).all()])
    const formerDay = totals([await prepare('DELETE FROM room_use_days WHERE (utc_day,guest_id) IN (SELECT utc_day,guest_id FROM room_use_days WHERE utc_day<? ORDER BY utc_day,guest_id LIMIT 100)', day).run()])
    assert.equal((await snapshot()).results.length, original.length - 99)
    assert.equal(await db.prepare(used).first('n'), 1)
    // An unreferenced guest exercises a negative FK lookup, with no retention-policy change.
    const guestDelete = totals([await db.prepare("DELETE FROM guests WHERE id='unused'").run()])
    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, [])
    output.push({ dayFirst, migration, first, duplicate, formerDay, allowance, guestDelete })
  } finally {
    await mf.dispose()
  }
}
writeFileSync(process.argv[2], JSON.stringify(output, null, 2))
