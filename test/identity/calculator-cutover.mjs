import assert from 'node:assert/strict'
import console from 'node:console'
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { URL } from 'node:url'

const db = new DatabaseSync(':memory:')
const midnight = 21_000 * 86_400
let now = midnight + 600
db.function('unixepoch', () => BigInt(now))
const migrations = new URL('../../migrations/', import.meta.url)
function apply(file) {
  db.exec(readFileSync(new URL(file, migrations), 'utf8'))
}

for (const file of readdirSync(migrations).sort().filter((file) => /^00(0[1-9]|1[0-5])_.*\.sql$/.test(file))) apply(file)

function room(id, createdAt) {
  db.prepare('INSERT INTO guests(id,created_at) VALUES (?,?)').run(id, createdAt)
  db.prepare('INSERT INTO rooms(id,organizer_guest_id,name,created_at) VALUES (?,?,?,?)').run(id, id, id, createdAt)
  participant(id, id + '-owner', id, createdAt)
}
function participant(roomId, id, guest, createdAt) {
  db.prepare(`INSERT INTO participants(id,room_id,guest_id,display_name,normalized_name,created_at,claimed_at)
    VALUES (?,?,?,?,?,?,?)`).run(id, roomId, guest, id, id, createdAt, guest ? createdAt : null)
}

room('unused', midnight + 30)
room('removed-profile', midnight + 30)
participant('removed-profile', 'removed', null, midnight + 60)
db.prepare("DELETE FROM participants WHERE id='removed'").run()
room('renamed', midnight - 60)
db.prepare("UPDATE rooms SET name='Renamed after midnight', name_revision=1 WHERE id='renamed'").run()
room('dated', midnight - 60)
participant('dated', 'dated-free', null, midnight - 50)
db.prepare("UPDATE rooms SET name='Changed again', name_revision=1 WHERE id='dated'").run()
room('expired', midnight - 86_400)
room('cleanup-only', midnight - 86_390)
db.prepare("UPDATE rooms SET name='Changed before expiry', name_revision=1 WHERE id='expired'").run()
room('tombstone', midnight - 60)
db.prepare('INSERT INTO guests(id,created_at) VALUES (?,?)').run('foreign', midnight)
participant('tombstone', 'tombstone-member', 'foreign', midnight + 5)
db.prepare("UPDATE rooms SET deleted_at=? WHERE id='tombstone'").run(midnight + 10)
room('legacy-limit', midnight + 30)
for (let i = 0; i < 15; i++) participant('legacy-limit', 'slot-' + i, null, midnight + 45)

apply('0016_room_capacity.sql')
apply('0017_payment_pair_index.sql')
db.prepare("INSERT INTO room_cleanup(room_id,owner,lease_until,stage) VALUES ('cleanup-only','old-worker',?,9)").run(now+30)
db.prepare("DELETE FROM participants WHERE id='cleanup-only-owner'").run()
assert.equal(db.prepare("SELECT free_profile_changed FROM rooms WHERE id='cleanup-only'").get().free_profile_changed,1)
apply('0018_calculator_lifecycle.sql')

const markers = Object.fromEntries(db.prepare('SELECT id,first_used_at FROM rooms').all().map(({id,first_used_at}) => [id,first_used_at]))
assert.deepEqual(markers, {
  unused: null, 'cleanup-only': null, 'removed-profile': now, renamed: now, dated: midnight - 50, expired: midnight - 1,
  tombstone: midnight + 5, 'legacy-limit': midnight + 45,
})
assert.deepEqual(db.prepare('SELECT guest_id FROM room_use_days ORDER BY guest_id').all().map(({guest_id})=>guest_id),
  ['legacy-limit','removed-profile','renamed','tombstone'])
assert.equal(db.prepare("SELECT until_at FROM foreign_room_holds WHERE guest_id='foreign'").get().until_at, midnight + 86_340)
assert.equal(db.prepare("SELECT count(*) AS count FROM participants WHERE room_id='legacy-limit'").get().count,16)
db.prepare("UPDATE rooms SET deleted_at=? WHERE id='removed-profile'").run(now)
const create = db.prepare('INSERT INTO rooms(id,organizer_guest_id,name,created_at) VALUES (?,?,?,?)')
assert.throws(() => create.run('replacement','removed-profile','Replacement',now), /room_day_used/)
now = midnight + 86_400
create.run('replacement','removed-profile','Replacement next UTC day',now)
assert.equal(db.prepare('SELECT first_used_at FROM rooms WHERE id=?').get('replacement').first_used_at,null)
assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
db.close()
console.log('Calculator cutover passed: removed profile, UTC rename, dated use, empty room, expired deadline, cleanup-only marker, tombstone hold and legacy roster.')
