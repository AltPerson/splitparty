import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'

it('keeps a purged organizer’s legacy UTC deadline and a retained room’s exact expiry', () => {
  const db = new DatabaseSync(':memory:')
  const day = 86_400
  const hour = 3_600
  const midnight = 20_000 * day
  let now = midnight - 16 * hour
  db.function('unixepoch', () => BigInt(now))
  const migrations = readdirSync('migrations').filter(name => name.endsWith('.sql')).sort()
  const apply = (name: string) => db.exec(readFileSync('migrations/' + name, 'utf8'))
  try {
    migrations.filter(name => name < '0030').forEach(apply)
    db.exec(`INSERT INTO guests VALUES ('purged', unixepoch()), ('retained', unixepoch()), ('expired', unixepoch());
      INSERT INTO rooms(id, organizer_guest_id, name, created_at)
        VALUES ('old', 'purged', 'old', unixepoch());`)
    now = midnight - hour
    db.exec("INSERT INTO rooms(id, organizer_guest_id, name, created_at) VALUES ('kept', 'retained', 'kept', unixepoch())")
    now = midnight + 7 * hour
    db.exec("INSERT INTO room_first_use(id) VALUES ('old'), ('kept')")
    now = midnight + 12 * hour
    db.exec(`INSERT INTO room_cleanup(room_id, owner, lease_until) VALUES ('old', 'cleanup', unixepoch() + 60);
      DELETE FROM rooms WHERE id = 'old';
      INSERT INTO room_use_days VALUES ('expired', unixepoch() / 86400 - 1);`)
    expect(db.prepare("SELECT count(*) AS n FROM room_use_days WHERE utc_day = unixepoch() / 86400").get()?.n).toBe(2)
    const admissions = () => db.prepare('SELECT * FROM room_creation_days ORDER BY utc_day').all()
    const before = admissions()
    migrations.filter(name => /^(0030|0031)_/.test(name)).forEach(apply)
    expect(admissions()).toEqual(before)
    const deadline = (guest: string) => db.prepare('SELECT expires_at FROM room_creator_cooldowns WHERE guest_id = ?').get(guest)?.expires_at
    expect(deadline('purged')).toBe(midnight + day)
    expect(deadline('retained')).toBe(midnight + 23 * hour)
    expect(deadline('expired')).toBeUndefined()
    const replacement = db.prepare("INSERT INTO rooms(id, organizer_guest_id, name, created_at) VALUES ('new', 'purged', 'new', unixepoch())")
    now = midnight + day - 1
    expect(() => replacement.run()).toThrow('room_day_used')
    expect(admissions()).toEqual(before)
    now += 1
    expect(replacement.run().changes).toBe(1)
    expect(deadline('purged')).toBe(now + day)
  } finally {
    db.close()
  }
})
