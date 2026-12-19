import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'
import { accessOptions, createGuest, identifyGuest, issueAccess, previewAccess, redeemRecovery, resolveGuest, revokeSession } from '../../worker/guest-store.ts'

const hash = n => createHash('sha256').update(String(n)).digest('hex')
const policy = { idle: 300, absolute: 3600, recovery: 90 }
const key = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const results = []
for (const withoutRowid of [false, true]) {
  const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'session', modules: true,
    script: 'export default {fetch(){return new Response()}}', compatibilityDate: '2026-11-23',
    d1Databases: { DB: 'layout' } }] }))
  try {
    const db = await mf.getD1Database('DB','session')
    const batch = async sql => db.batch(sql.map(text => db.prepare(text)))
    for (const file of readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()) {
      await batch(unstable_splitSqlQuery(readFileSync('migrations/'+file,'utf8')))
    }
    const q = (sql, ...values) => db.prepare(sql).bind(...values)
    // Realistic-length random token keys, including active, revoked and expired rows on the same identity.
    for (let start=0; start<256; start+=16) {
      const records=[]
      for (let i=start; i<start+16; i++) {
        records.push(q('INSERT INTO guests VALUES (?,unixepoch()-3600)',key(i)))
        for (let j=0; j<4; j++) records.push(q(
          `INSERT INTO guest_sessions VALUES (?,?,unixepoch()-3600,unixepoch()+?,unixepoch()+?,CASE WHEN ? THEN unixepoch()-30 END)`,
          hash(i*4+j),key(i),j===3?-1:600,3600,j===2?1:0))
      }
      await db.batch(records)
    }
    const snapshot = async () => (await db.prepare('SELECT * FROM guest_sessions ORDER BY token_hash').all()).results
    const old = await snapshot()
    assert.equal(old.length,1024)
    const meters={}; let current
    const count = r => { current.reads+=r.meta.rows_read; current.writes+=r.meta.rows_written; current.sql++ }
    const asBound = new WeakMap()
    function wrap(stmt) {
      const wrapper = {
        bind: (...args) => wrap(stmt.bind(...args)),
        first: async () => {const r=await stmt.all();count(r);return r.results[0]??null},
        run: async () => {const r=await stmt.run();count(r);return r},
      }
      asBound.set(wrapper,stmt)
      return wrapper
    }
    const measured = { prepare: sql => wrap(db.prepare(sql)), batch: async stmts => {
      const records=await db.batch(stmts.map(s=>asBound.get(s))); records.forEach(count); return records
    } }
    function mark(name) { current=meters[name]={reads:0,writes:0,sql:0} }
    const size = async () => (await db.prepare('SELECT 1').all()).meta.size_after
    const beforeSize=await size()
    mark('conversion')
    if (withoutRowid) {
      const statements=[
        `CREATE TABLE sessions_copy (
          token_hash TEXT PRIMARY KEY NOT NULL CHECK(length(token_hash)=64), guest_id TEXT NOT NULL REFERENCES guests(id),
          created_at INTEGER NOT NULL,idle_expires_at INTEGER NOT NULL,absolute_expires_at INTEGER NOT NULL,revoked_at INTEGER,
          CHECK(created_at<idle_expires_at AND idle_expires_at<=absolute_expires_at),
          CHECK(revoked_at IS NULL OR revoked_at>=created_at)) STRICT, WITHOUT ROWID`,
        'INSERT INTO sessions_copy SELECT * FROM guest_sessions',
        'DROP TABLE guest_sessions','ALTER TABLE sessions_copy RENAME TO guest_sessions',
        'CREATE INDEX guest_sessions_by_guest ON guest_sessions(guest_id)',
      ]
      ;(await batch(statements)).forEach(count)
      assert.deepEqual(await snapshot(),old)
    }
    const populatedSize=await size()
    const now=Number(await db.prepare('SELECT unixepoch() AS n').first('n'))
    const [a,b,c,extra,restored,expired]=Array.from({length:6},(_,i)=>hash(i+2000))
    const [connect,transfer,legacy]=Array.from({length:3},(_,i)=>hash(i+3000))
    const connectHashes = { connect, transfer: hash('x') }
    const transferHashes = { transfer, connect: null }
    const anonymous = { hash: null, kind: 'anonymous' }
    mark('create'); const guestId=await createGuest(measured,a,now,policy)
    const actor={hash:a,guestId}
    mark('identify'); assert.equal((await identifyGuest(measured,a,now)).guest_id,guestId)
    mark('renew'); assert.equal((await resolveGuest(measured,a,now+1,policy.idle)).guest_id,guestId)
    mark('sameSecond'); assert.equal((await resolveGuest(measured,a,now+1,policy.idle)).guest_id,guestId)
    mark('options'); assert.equal((await accessOptions(measured,a)).active_sessions,1)
    mark('connectIssue')
    assert.ok(await issueAccess(measured, actor, { purpose: 'connect', tokenHash: connect, credentialId: key(401) }))
    mark('connectPreview')
    assert.equal((await previewAccess(measured, connectHashes, null)).receiver, 'anonymous')
    mark('connectRedeem')
    assert.equal((await redeemRecovery(measured, {
      hashes: connectHashes, sessionHash: b, policy, receiver: anonymous,
    })).guest_id, guestId)
    mark('twoDevices'); assert.equal((await accessOptions(measured,a)).active_sessions,2)
    mark('capIssue')
    assert.equal(await issueAccess(measured, actor, { purpose: 'connect', tokenHash: hash('extra'), credentialId: key(402) }), null)
    // Seed a valid outstanding link to isolate the atomic redemption cap from issuance/cooldown.
    await q(`INSERT INTO recovery_tokens(token_hash,guest_id,created_at,expires_at,purpose,credential_id,issuer_hash)
      VALUES (?,?,unixepoch(),unixepoch()+60,'connect',?,?)`,hash('extra'),guestId,key(402),a).run()
    mark('capRedeem')
    assert.equal((await redeemRecovery(measured, {
      hashes: { connect: hash('extra'), transfer: hash('x') }, sessionHash: extra, policy, receiver: anonymous,
    })).code, 'active_session_limit')
    mark('transferIssue')
    assert.ok(await issueAccess(measured, actor, { purpose: 'transfer', tokenHash: transfer, credentialId: key(403) }))
    mark('receiverChanged')
    assert.equal((await redeemRecovery(measured, {
      hashes: transferHashes, sessionHash: extra, policy, receiver: { hash: b, kind: 'anonymous' },
    })).code, 'receiver_changed')
    assert.equal((await previewAccess(measured, transferHashes, b)).receiver, 'same-profile')
    mark('transferRedeem')
    assert.equal((await redeemRecovery(measured, {
      hashes: transferHashes, sessionHash: c, policy, receiver: anonymous,
    })).guest_id, guestId)
    mark('oldRevoked'); assert.equal(await identifyGuest(measured,a,now),null); assert.equal(await identifyGuest(measured,b,now),null)
    mark('sessionCountAfterTransfer'); assert.equal((await accessOptions(measured,c)).active_sessions,1)
    await q(`UPDATE recovery_tokens SET revoked_at=unixepoch() WHERE guest_id=? AND consumed_at IS NULL AND revoked_at IS NULL`,guestId).run()
    await q(`INSERT INTO recovery_tokens(token_hash,guest_id,created_at,expires_at) VALUES (?,?,unixepoch(),unixepoch()+90)`,legacy,guestId).run()
    mark('legacyRestore')
    assert.equal((await redeemRecovery(measured, {
      hashes: { transfer: legacy, connect: null }, sessionHash: restored, policy, receiver: anonymous,
    })).guest_id, guestId)
    mark('oldTransferRevoked'); assert.equal(await identifyGuest(measured,c,now),null)
    mark('revoke'); await revokeSession(measured,restored,now+1)
    assert.equal(await identifyGuest(measured,restored,now+1),null)
    await q(`INSERT INTO guest_sessions VALUES (?,?,unixepoch()-1000,unixepoch()-1,unixepoch()+100,NULL)`,expired,guestId).run()
    mark('expired'); assert.equal(await resolveGuest(measured,expired,now,policy.idle),null)
    mark('retainedGuestLookup'); assert.equal((await accessOptions(measured,old.find(s=>s.revoked_at===null && s.idle_expires_at>now).token_hash)).active_sessions,2)
    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results,[])
    results.push({ withoutRowid,preserved:old.length, beforeSize,populatedSize,meters })
  } finally { await mf.dispose() }
}
assert.equal(results.length,2)
if (process.argv[2]) writeFileSync(process.argv[2],JSON.stringify(results,null,2))
process.stdout.write('PASS populated session layout comparison and identity lifecycle\n')
