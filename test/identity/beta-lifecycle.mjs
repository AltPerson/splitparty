// node test/identity/beta-lifecycle.mjs <source checkout> <output.json> ordinary|boundary|matched|deletion|guards|access
// Each invocation uses a new in-memory local D1 and the repository's metered Worker.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import process from 'node:process'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { Buffer } from 'node:buffer'
import console from 'node:console'
import { URL } from 'node:url'
import { checkFinalRoomAccess } from './final-room-access.mjs'
import { checkRoomBudgets } from './beta-budget-checks.mjs'

const [, , checkout, output, mode] = process.argv
assert.ok(['ordinary', 'boundary', 'matched', 'deletion', 'guards', 'access'].includes(mode))
const viewers = Number(process.argv[5] ?? 0)
const variant = process.argv[6] ?? 'shared'
assert.ok(['shared', 'devices', 'free'].includes(variant))
assert.ok(!viewers || (mode === 'boundary' && (variant === 'free' ? [14, 28] : [15, 30]).includes(viewers)))
assert.ok(variant === 'shared' || viewers)
const stress = variant !== 'shared'
// Stage selects the client protocol. The checkout determines the actual server policy.
const stage = process.argv[7] ?? 'baseline'
assert.ok(['baseline', 'A', 'AB'].includes(stage))
const combined = stress && stage !== 'baseline'
const source = resolve(checkout)
const require = createRequire(join(source, 'package.json'))
const { Miniflare, convertV4MiniflareOptions } = require('miniflare')
const { unstable_splitSqlQuery } = require('wrangler')
const { build } = require('esbuild')
const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim()
const head = git('rev-parse','HEAD')
const tree = git('rev-parse','HEAD^{tree}')
git('diff','--quiet','HEAD','--','domain','worker','migrations','test/identity/worker.ts','package-lock.json')
const harnessSha256 = createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex')
const migrations = readdirSync(join(source, 'migrations')).filter(f => f.endsWith('.sql')).sort()
const beta = migrations.some(f => f.startsWith('0031_'))
assert.ok(beta || mode === 'matched')
const ordinary = mode === 'ordinary'
const probes = mode !== 'matched'
const people = ordinary ? 4 : 15
const matched = mode === 'matched'
const slots = ordinary ? 5 : matched ? 30 : 50
const replacements = ordinary ? 1 : matched ? 5 : 10
const edits = ordinary ? 2 : matched ? 20 : 100
const script = (await build({ entryPoints: [join(source, viewers ? 'test/realtime/lifecycle-worker.ts' : 'test/identity/worker.ts')], bundle: true,
  write: false, format: 'esm', platform: 'neutral', external: ['node:*'] })).outputFiles[0].text
const runtime = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'replay', modules: true, script,
  compatibilityDate: '2026-11-23', compatibilityFlags: ['nodejs_als'], d1Databases: { DB: 'replay', ...(viewers && {METER:'instrumentation'}) },
  ...(viewers && { durableObjects: { ROOM_SYNC: { className: 'TestRoomSync', useSQLite: true } } }),
  bindings: { ALLOW_LOCAL_HTTP: 'true', ROOM_DAILY_CREATION_LIMIT: '5' } }] }))
const db = await runtime.getD1Database('DB', 'replay')
const meterDB = viewers && await runtime.getD1Database('METER','replay')
if (meterDB) {
  const columns = ['reads','writes','attempts','covered','alarms','invocations','closes','messages','errors',
    'alarmReads','alarmWrites','alarmAttempts','alarmCovered']
  await meterDB.exec('CREATE TABLE totals('+columns.map(name => name+' INTEGER NOT NULL DEFAULT 0 CHECK ('+name+'>=0)').join(',')+')')
  await meterDB.exec('INSERT INTO totals DEFAULT VALUES')
  await meterDB.exec('CREATE TABLE storage_calls(op TEXT PRIMARY KEY,n INTEGER)')
  await meterDB.exec('CREATE TABLE alarm_samples(reads INTEGER CHECK(reads>=0),writes INTEGER CHECK(writes>=0),n INTEGER,PRIMARY KEY(reads,writes))')
}
const origin = 'http://127.0.0.1'
// Anchor both cohorts in the near future: connect-token redemption uses SQLite
// wall time and must precede the first paced read made on that second device.
const midnight = (Math.floor(Date.now() / 86400000) + (stress ? 2 : 0)) * 86400
let tick = midnight - 3600
let period = 'A'
const raw = []
const checkpoints = []
const roomTables = ['rooms','room_invitations','participants','expenses','expense_participant_refs',
  'settlement_rounds','settlement_audit','calculation_versions','room_lifecycle_audit','room_cleanup']
const ledgers = ['room_creation_days',beta ? 'room_creator_cooldowns' : 'room_use_days','foreign_room_holds',
  'guests','guest_sessions','recovery_tokens']
const select = async sql => (await db.prepare(sql).all()).results
async function checkpoint(label) {
  const counts = {}
  for (const table of [...roomTables, ...ledgers]) counts[table] = (await select('SELECT count(*) AS n FROM ' + table))[0].n
  const { meta } = await db.prepare('SELECT 1').all()
  checkpoints.push({ label, counts, dbBytes: meta.size_after })
  return counts
}
// Foreground revisits in the original workload represent opening a view, including
// warm history/calculation views. Focus, retries and live signal processing are passive.
const explicitReads = new Set(['room entry','active revisit','review saved expense','history cold','history warm',
  'calculation cold','calculation warm','former calculation'])
async function call(action, path, { actor, room, method = 'GET', data, status = 200, code, headers = {}, explicit = explicitReads.has(action) } = {}) {
  if (!['subscriber snapshot', 'subscribed calculation', 'room navigation session'].includes(action)) tick++
  const roomNavigation = stage === 'AB' && (action === 'room entry' || action === 'active revisit' ||
    action === 'subscriber snapshot' && explicit)
  if (roomNavigation) {
    // The SPA records the user's anchor navigation independently from its cached
    // room query. Charge the extra real Worker call at the same simulated second.
    const navigation = await call('room navigation session','/api/session',{actor,room,explicit:true})
    assert.equal(navigation.body.guestId,actor.guestId)
    // Opening the calculations panel also counts its user-initiated combined read.
    explicit = action === 'subscriber snapshot' && combined
  }
  const started = performance.now()
  const response = await runtime.dispatchFetch(origin + path, { method, headers: { Origin: origin,
    'Content-Type': 'application/json', 'X-Test-Capacity': '1', 'X-Test-Session-Clock': String(tick),
    'X-SplitParty-Finance': 'expense-allocation-v4', ...(actor && { Cookie: actor.cookie }),
    ...(actor && stage !== 'baseline' && { 'X-Expected-Guest-Id':actor.guestId }),
    ...(explicit && stage !== 'baseline' && { 'X-Session-Activity':'explicit' }), ...headers },
    ...(data && { body: JSON.stringify(data) }) })
  const text = await response.text()
  assert.ok([status].flat().includes(response.status), action + ' ' + response.status + ': ' + text.slice(0,220))
  const body = JSON.parse(text)
  if (code) assert.equal(body.error.code, code, action)
  const meter = JSON.parse(response.headers.get('X-Test-Capacity'))
  if (response.ok) assert.equal(meter.covered, meter.attempts, action)
  if (stage === 'AB' && method === 'GET' && !explicit) assert.equal(meter.session.writes,0,action + ' must be passive')
  raw.push({ period, action, room: room?.label, method, status: response.status, code: body.error?.code, elapsedMs: Math.round((performance.now() - started) * 100) / 100,
    cron: path === '/__test-capacity-cleanup', calls: meter.calls, attempts: meter.attempts, covered: meter.covered,
    reads: meter.reads, writes: meter.writes, sessionWrites: meter.session.writes, responseBytes: Buffer.byteLength(text),
    ...(stage !== 'baseline' && method === 'GET' && { activityIntent:explicit ? 'explicit' : 'passive' }),
    ...(action === 'subscriber snapshot' && { snapshot: 'baseRevision' in body ? 'delta' : 'full' }),
    sqlResultBytes: meter.resultBytes, dbBytes: meter.dbBytes })
  if (room?.live && response.ok && ['add expense','add with failed receipt read','edit expense','delete pending','finalize','late profile claim'].includes(action)) await room.live.refresh()
  return { body, cookie: response.headers.get('Set-Cookie')?.split(';')[0] }
}
async function actor(room) {
  const {cookie,body} = await call('guest session','/api/session',{room,method:'POST',status:201})
  return {cookie,guestId:body.guestId}
}
const inRoom = async (room, action, tail, options = {}) => (await call(action, room.path + tail,
  { actor: room.owner, room, ...options })).body
const active = '/expenses?include=active'
const availability = async () => (await call('global availability','/api/rooms/availability')).body
async function onboard(label) {
  const room = {label, actors: [], items: []}
  room.owner = await actor(room)
  const available = await availability()
  assert.equal(available.available,true)
  if (beta) {
    assert.equal(available.limit,5)
    assert.ok(available.remaining > 0)
  }
  const {body: created} = await call('create room','/api/rooms',{room,actor:room.owner,method:'POST',
    status:201,data:{name:'Capacity '+label,displayName:'Owner'}})
  room.path = '/api/rooms/' + created.room.id
  room.owner.id = created.room.participantId
  room.actors.push(room.owner)
  const token = new URL(created.invitationUrl).hash.slice(1)
  room.invitationToken = token
  for (let i=1; i<people; i++) {
    const sharedMember = stress && i === 1 && early.length ? early[0].actors[1] : null
    const member = sharedMember ? {...sharedMember} : await actor(room)
    if ((!viewers || variant === 'free') && beta && i === people - 1 && mode !== 'deletion' && mode !== 'guards') {
      const reserve = await inRoom(room,'reserve profile','/participants',{method:'POST',status:201,data:{displayName:'Макс'}})
      member.id = reserve.id
      room.lateClaim = {member,token}
      room.actors.push(member)
      continue
    }
    await call('invitation preview','/api/invitations/preview',{room,actor:member,method:'POST',data:{token,versioned:true}})
    const {body: joined} = await call('join room','/api/invitations/join',{room,actor:member,method:'POST',
      status:201,data:{token,displayName:'Person '+i}})
    member.id = joined.participantId
    room.actors.push(member)
  }
  const view = await inRoom(room,'room entry',active)
  assert.equal(view.details.participants.length,people)
  room.intent = {'X-Membership-Version':String(view.details.room.membershipVersion),'X-Roster-Version':String(view.details.room.rosterVersion)}
  if (viewers) room.live = await subscribeRoom(room)
  return room
}
const channels = []
const liveTotals = { upgrades: 0, upgradeReads: 0, upgradeWrites: 0, upgradeAttempts: 0, upgradeCovered: 0, frames: 0, doReads: 0, doWrites: 0, alarms: 0, invocations: 0 }
// Wait for real room signals before reading. All viewers read in the same
// simulated second, and each write is spaced far enough to avoid coalescing.
function freeQuery(view) {
  const free = view.details.participants.filter(person => !person.claimed).sort((a,b)=>a.id.localeCompare(b.id))
  return free.length ? '&free=' + free.map(person=>Number(person.canRemove)).join('') : ''
}
async function subscribeRoom(room) {
  const peers = []
  room.channels = []
  const id = room.path.split('/').pop()
  for (let i = 0; i < viewers; i++) {
    const claimed = room.actors.length - Number(Boolean(room.lateClaim))
    const primary = room.actors[i % claimed]
    const actor = stress && i >= claimed ? await connectDevice(room, primary) : primary
    const upgrade = await runtime.dispatchFetch(origin + room.path + '/live', {headers: {
      Upgrade: 'websocket', Origin: origin, Cookie: actor.cookie,
      'Sec-WebSocket-Protocol': 'splitparty.room.v1, guest.' + actor.guestId,
    }})
    assert.equal(upgrade.status, 101)
    const meter = JSON.parse(upgrade.headers.get('X-Test-Realtime'))
    liveTotals.upgrades++
    liveTotals.upgradeReads += meter.reads
    liveTotals.upgradeWrites += meter.writes
    liveTotals.upgradeAttempts += meter.attempts
    liveTotals.upgradeCovered += meter.covered
    const ws = upgrade.webSocket
    const peer = { actor, revision: -1 }
    ws.addEventListener('message', event => {
      if (event.data === 'pong') return
      const message = JSON.parse(event.data)
      if (message.type === 'unavailable') {
        if (ws.readyState === 1) ws.close(1000)
        return
      }
      peer.revision = message.revision
      if (message.type === 'changed') liveTotals.frames++
    })
    ws.accept()
    room.channels.push(ws)
    channels.push(ws)
    peers.push(peer)
    const initial = await subscriberSnapshot(room, peer, active, true)
    peer.applied = initial.syncRevision
    peer.free = freeQuery(initial)
  }
  let lastRevision = await db.prepare('SELECT sync_revision FROM rooms WHERE id=?').bind(id).first('sync_revision')
  return {peers, async refresh() {
    const target = ++lastRevision
    const end = Date.now() + 10000
    while (!peers.every(p => p.revision >= target)) {
      assert.ok(Date.now() < end, 'missing change frame')
      await sleep(5)
    }
    await Promise.all(peers.map(async peer => {
      const path = peer.applied === undefined ? active : active + '&since=' + peer.applied + peer.free
      const result = await subscriberSnapshot(room, peer, path, false)
      if (result.syncRevision !== undefined) assert.equal(result.syncRevision,target)
      if ('baseRevision' in result) assert.equal(result.baseRevision,peer.applied)
      if (result.details) peer.free = freeQuery(result)
      peer.applied = result.syncRevision
    }))
  }}
}
async function subscriberSnapshot(room, peer, path, explicit) {
  const previous = peer.finance
  const hint = previous ? '&knownCalculation=' + [previous.participantId,previous.revision,previous.rosterVersion].join('.') : ''
  const options = {actor:peer.actor,explicit}
  const result = await inRoom(room,'subscriber snapshot',path + (combined ? '&personal=1' + hint : ''),options)
  if (!stress) {
    assert.equal('personal' in result,false)
    return result
  }
  const next = combined ? result.personal : await inRoom(room,'subscribed calculation','/calculations' + hint.replace('&','?'),options)
  assert.equal(next.participantId,peer.actor.id)
  if (next.pairs === null) {
    assert.ok(previous && Array.isArray(previous.pairs))
    assert.equal(next.hasFinalized,null)
    assert.equal(next.revision,previous.revision)
    assert.equal(next.rosterVersion,previous.rosterVersion)
    peer.finance = {...next,pairs:previous.pairs,hasFinalized:previous.hasFinalized}
  } else {
    assert.ok(Array.isArray(next.pairs))
    assert.equal(typeof next.hasFinalized,'boolean')
    peer.finance = next
  }
  return result
}

async function connectDevice(room, primary) {
  if (secondDevices.has(primary.guestId)) return {...primary, cookie:secondDevices.get(primary.guestId)}
  const {body} = await call('issue second device', '/api/profile-access', {room, actor:primary, method:'POST', status:201,
    headers:{'X-Expected-Guest-Id':primary.guestId}, data:{purpose:'connect'}})
  const token = new URL(body.url).hash.slice(1)
  const {body:plan} = await call('preview second device','/api/profile-access/preview',{room,method:'POST',data:{token}})
  const accepted = await call('connect second device','/api/profile-access/redeem',{room,method:'POST',data:{token,receiver:plan.receiver}})
  assert.equal(accepted.body.guestId,primary.guestId)
  assert.ok(accepted.cookie && accepted.cookie !== primary.cookie)
  secondDevices.set(primary.guestId, accepted.cookie)
  return {...primary,cookie:accepted.cookie}
}

async function spend(room) {
  const details = { description:'Shared expense',amount:1500,payerId:room.owner.id,consumerIds:room.actors.map(p=>p.id) }
  const headers = {...room.intent,'X-SplitParty-Overview':'1'}
  let created = 0
  const insert = async () => {
    const interrupt = probes && room.items.length === 0
    const payerId = room.actors[created % people].id
    const consumerIds = created % 3 === 0 ? details.consumerIds.slice(0,2) : details.consumerIds
    const saved = await inRoom(room,interrupt ? 'add with failed receipt read' : 'add expense','/expenses',{
      method:'POST',status:201,data:{...details,payerId,consumerIds},headers:interrupt ? {...headers,'X-Test-Receipt-Read-Failure':'1'} : headers})
    created++
    room.items.push(saved.expense)
    if (interrupt) {
      assert.equal(saved.overview,null)
      const fresh = await inRoom(room,'recover acknowledged add',active)
      assert.equal(fresh.expenseUsage.additions,created)
      assert.equal(fresh.expenses.filter(item=>item.id===saved.expense.id).length,1)
    } else assert.equal(saved.overview.expenses.length,room.items.length)
  }
  for (let i=0;i<slots;i++) await insert()
  const refuse = (action, code) => inRoom(room,action,'/expenses',{method:'POST',status:409,code,data:details,headers})
  if (probes && !ordinary) await refuse('refuse full slots','expense_limit_reached')
  for (let i=0;i<replacements;i++) {
    const old = room.items.shift()
    await inRoom(room,'delete pending','/expenses/'+old.id,{method:'DELETE',data:{expectedRevision:old.revision},headers})
    await insert()
  }
  if (probes && !ordinary) await refuse('refuse addition budget','beta_add_limit')
  const path = '/expenses/'+room.items[0].id
  const change = (i,rev) => ({ ...details,description:'Edited '+i,consumerIds:i%2 ? details.consumerIds : details.consumerIds.slice(0,2),expectedRevision:rev })
  for (let i=0;i<edits;i++) {
    const {expense} = await inRoom(room,'edit expense',path,{method:'PATCH',data:change(i,room.items[0].revision),headers})
    room.items[0] = expense
  }
  if (probes) {
    if (!ordinary) await inRoom(room,'refuse edit budget',path,{method:'PATCH',status:409,code:'beta_edit_limit',data:change(edits,room.items[0].revision),headers})
    await inRoom(room,'review saved expense',path)
    await inRoom(room,'reconcile current overview',active)
  }
  if (mode === 'deletion') {
    for (const item of room.items) await inRoom(room,'delete remaining pending','/expenses/'+item.id,{
      method:'DELETE',data:{expectedRevision:item.revision},headers})
    const empty = await inRoom(room,'empty room after deletions',active)
    assert.equal(empty.expenses.length,0)
    assert.deepEqual(empty.expenseUsage,{additions:60,edits:100})
    await refuse('refuse add in emptied room','beta_add_limit')
    return
  }
  const selection = room.items.map(({id,revision})=>({expenseId:id,expectedRevision:revision}))
  for (let i=0;i<(ordinary?1:30);i++) await inRoom(room,'preview revisit','/settlements/preview',{method:'POST',data:{selection},headers:room.intent})
  await inRoom(room,'preview','/settlements/preview',{method:'POST',data:{selection},headers:room.intent})
  await inRoom(room,'finalize','/settlements',{method:'POST',status:201,data:{selection,confirmed:true},headers:room.intent})
  if (probes) await refuse('refuse finalized room','beta_finalized')
  if (room.lateClaim) {
    const {member,token} = room.lateClaim
    if (migrations.some(file => file.startsWith('0037_'))) {
      if (stress) {
        await inRoom(room,'issue before rotation','/profile-invitation',{method:'POST',status:201,data:{participantId:member.id}})
      }
      const issued = await inRoom(room,'issue final profile invitation','/profile-invitation',{
        method:'POST',status:201,actor:room.actors[1],data:{participantId:member.id}})
      const profileToken = new URL(issued.invitationUrl).hash.slice('#profile-'.length)
      const preview = (await call('late invitation preview','/api/invitations/preview',{
        room,actor:member,method:'POST',data:{profileToken}})).body
      assert.equal(preview.profile.id,member.id)
      const claim = (await call('late profile claim','/api/invitations/join',{
        room,actor:member,method:'POST',data:{profileToken}})).body
      assert.equal(claim.participantId,member.id)
    } else {
      const preview = (await call('late invitation preview','/api/invitations/preview',{room,actor:member,method:'POST',data:{token,versioned:true}})).body
      assert.equal(preview.finalized,true)
      assert.equal(preview.retainedProfileCount,people)
      const claim = (await call('late profile claim','/api/invitations/join',{room,actor:member,method:'POST',
        data:{token,participantId:member.id,rosterVersion:preview.rosterVersion}})).body
      assert.equal(claim.participantId,member.id)
    }
  }
  assert.equal((await inRoom(room,'after final',active)).finalizedCount,slots)
  const history = active+'&pairedHistory=1'
  assert.equal((await inRoom(room,'history cold',history)).finalized.length,slots)
  const views = []
  for (const p of room.actors) {
    const view = await inRoom(room,'calculation cold','/calculations',{actor:p})
    assert.equal(view.participantId,p.id)
    if (combined) {
      for (const peer of room.live.peers.filter(peer => peer.actor.id === p.id)) assert.deepEqual(peer.finance,view)
    }
    const balance = view.pairs.reduce((sum,pair)=>sum+pair.outgoing-pair.incoming,0)
    const expected = room.items.reduce((sum,e) => sum
      + (e.consumerIds.includes(p.id) ? e.amount / e.consumerIds.length : 0)
      - (e.payerId === p.id ? e.amount : 0),0)
    assert.equal(balance,expected)
    views.push(view)
  }
  for(let i=0;i<(ordinary?8:120);i++) await inRoom(room,'active revisit',active,{actor:room.actors[i%people]})
  for(let i=0;i<(ordinary?2:30);i++) {
    const thin = await inRoom(room,'history warm',history+'&knownFinalized='+slots,{actor:room.actors[i%people]})
    assert.equal(thin.rounds,null)
  }
  for(let i=0;i<people;i++){
    const v=views[i]
    const thin=await inRoom(room,'calculation warm','/calculations?knownCalculation='+[v.participantId,v.revision,v.rosterVersion].join('.'),{actor:room.actors[i]})
    assert.equal(thin.pairs,null)
  }
}
const cron = async action => (await call(action,'/__test-capacity-cleanup',{method:'POST'})).body
async function completeSchedule(day) {
  const used = raw.filter(row=>row.period===day && row.cron).length
  assert.ok(used<=288)
  for(let i=used;i<288;i++) assert.equal((await cron('idle scheduled sweep')).steps,0)
}
async function denyGlobal() {
  const candidate = await actor()
  assert.equal((await availability()).remaining,0)
  await call('refuse sixth creation','/api/rooms',{actor:candidate,method:'POST',status:429,
    code:'room_creation_budget',data:{name:'Excess room',displayName:'Owner'}})
}
async function probeReturnAndFocus(room) {
  const member = room.actors[1]
  for (const ws of room.channels) if (ws.readyState === 1) ws.close(1000)
  const until = Date.now() + 30000
  while (room.channels.some(ws => ws.readyState !== 3)) {
    assert.ok(Date.now() < until, 'test clients must acknowledge close before reconnect')
    await sleep(10)
  }
  const opened = await runtime.dispatchFetch(origin + room.path + '/live', {headers:{
    Upgrade:'websocket', Origin:origin, Cookie:member.cookie, 'Sec-WebSocket-Protocol':'splitparty.room.v1, guest.' + member.guestId,
  }})
  assert.equal(opened.status, 101)
  const meter=JSON.parse(opened.headers.get('X-Test-Realtime'))
  liveTotals.upgrades++
  liveTotals.upgradeReads+=meter.reads
  liveTotals.upgradeWrites+=meter.writes
  liveTotals.upgradeAttempts+=meter.attempts
  liveTotals.upgradeCovered+=meter.covered
  const ws=opened.webSocket
  const ready = new Promise(done => ws.addEventListener('message', event => {
    if (event.data !== 'pong' && JSON.parse(event.data).type === 'ready') done()
  }))
  ws.accept()
  channels.push(ws)
  await Promise.race([ready, sleep(10000).then(()=>{throw Error('reconnect ready missing')})])
  const current = await inRoom(room,'reconnect overview',active,{actor:member})
  await inRoom(room,'focus same revision',active+'&since='+current.syncRevision,{actor:member})
  await call('focus personal allowance','/api/rooms/allowance',{room,actor:member})
  await availability()
  ws.close(1000)
  await inRoom(room,'leave after final','/membership',{method:'POST',actor:member,data:{action:'leave',
    actorVersion:current.details.room.membershipVersion,rosterVersion:current.details.room.rosterVersion}})
  const finance = await inRoom(room,'former calculation','/calculations',{actor:member})
  assert.equal(finance.participantId,member.id)
  const {body:plan} = await call('return preview','/api/invitations/preview',{room,actor:member,method:'POST',
    data:{token:room.invitationToken,versioned:true}})
  assert.equal(plan.returning.allowed,true)
  const {body:restored} = await call('return to prior room','/api/invitations/restore',{room,actor:member,method:'POST',
    data:{token:room.invitationToken,rosterVersion:plan.rosterVersion,membershipVersion:plan.returning.membershipVersion}})
  assert.equal(restored.participantId,member.id)
}

const liveCheckpoints = {}
async function checkpointLive(label) {
  if (!viewers) return
  const [totals, storage] = await meterDB.batch([
    meterDB.prepare('SELECT * FROM totals'),
    meterDB.prepare('SELECT op,n FROM storage_calls ORDER BY op'),
  ])
  liveCheckpoints[label] = {...totals.results[0], storage:Object.fromEntries(storage.results.map(row=>[row.op,row.n])),
    upgrades:liveTotals.upgrades,upgradeReads:liveTotals.upgradeReads,upgradeWrites:liveTotals.upgradeWrites,
    upgradeAttempts:liveTotals.upgradeAttempts,upgradeCovered:liveTotals.upgradeCovered}
}
const secondDevices = new Map()
const groupSize = 5
const early=[], late=[]
try {
  for (const file of migrations) {
    const sql = unstable_splitSqlQuery(readFileSync(join(source,'migrations',file),'utf8'))
    await db.batch(sql.map(query=>db.prepare(query)))
  }
  assert.equal((await checkpoint('empty')).rooms,0)
  if (mode === 'access') {
    await checkFinalRoomAccess(db,call,actor)
    writeFileSync(output,JSON.stringify({head,tree,mode,harnessSha256,raw}))
    console.log('PASS: final/profile and claim/claim races, spent token after deletion, post-final guards, granted return, live reads and expiry')
  } else if (mode === 'guards') {
    const room = await onboard('concurrency')
    await checkRoomBudgets(room, db, inRoom)
    writeFileSync(output, JSON.stringify({head,tree,mode,harnessSha256,migrations:migrations.length,raw}))
    console.log('PASS: three final-slot races, direct guards, no-op, rollback and completion')
  } else await lifecycle()
} finally {
  for (const ws of channels) { if (ws.readyState === 1) ws.close(1000) }
  await runtime.dispose()
}

async function lifecycle() {
  if (probes) {
    const guest = await actor()
    await db.prepare("CREATE TRIGGER fixture_abort_invitation BEFORE INSERT ON room_invitations BEGIN SELECT raise(ABORT,'fixture rollback'); END").run()
    await call('rollback creation','/api/rooms',{actor:guest,method:'POST',status:500,data:{name:'Rollback',displayName:'Owner'}})
    await db.prepare('DROP TRIGGER fixture_abort_invitation').run()
    const state = await checkpoint('after rollback')
    assert.deepEqual([state.rooms,state.room_creator_cooldowns,state.room_creation_days],[0,0,0])
  }
  for(let i=0;i<groupSize;i++) early.push(await onboard('A'+i))
  if(probes) await denyGlobal()
  await completeSchedule('A')
  await checkpointLive('A')
  // The D1 wall clock is real. Move yesterday's admission ledger back one UTC key.
  // No successful creation is erased. Both cohorts retain their full room graphs.
  await db.prepare('UPDATE room_creation_days SET utc_day=utc_day-1').run()
  period='B'
  tick=midnight+60
  const reset = await availability()
  assert.equal(reset.available,true)
  if (beta) assert.equal(reset.remaining,5)
  if(probes) {
    const personal=(await call('personal cooldown after UTC reset','/api/rooms/allowance',{actor:early[0].owner})).body
    assert.equal(personal.remaining,0)
    await call('refuse personal cooldown','/api/rooms',{actor:early[0].owner,method:'POST',status:429,code:'room_day_used',data:{name:'Too early',displayName:'Owner'}})
  }
  for(let i=0;i<groupSize;i++) late.push(await onboard('B'+i))
  if(probes) await denyGlobal()
  assert.equal((await checkpoint('overlap')).rooms,2*groupSize)
  for(const room of [...early,...late]) {
    await spend(room)
    if (stress) await probeReturnAndFocus(room)
  }
  await checkpoint('after work')
  // Advance due dates only in this disposable fixture. These writes are not metered.
  for(const room of early) {
    const id=room.path.split('/').pop()
    await db.prepare('UPDATE rooms SET created_at=unixepoch()-86400 WHERE id=?').bind(id).run()
    if(beta) await db.prepare('UPDATE room_creator_cooldowns SET expires_at=unixepoch() WHERE guest_id=(SELECT organizer_guest_id FROM rooms WHERE id=?)').bind(id).run()
    await inRoom(room,'expired access','',{status:404})
  }
  let purged=0
  for(let sweep=0;sweep<2*early.length+2 && purged<early.length;sweep++) {
    const cleanup=await cron('auto purge')
    assert.ok(cleanup.steps>0 && cleanup.steps<=12)
    purged+=cleanup.rooms
  }
  assert.equal(purged,early.length)
  assert.equal((await checkpoint('after automatic purge')).rooms,late.length)
  for(const room of late) {
    // The manual deletion timestamp and the cleanup eligibility check must use
    // the same SQLite wall clock. Session pacing uses synthetic future seconds.
    const headers = stress ? {'X-Test-Session-Clock':String((await select('SELECT unixepoch() AS now'))[0].now)} : {}
    const result=await inRoom(room,'manual deletion','/delete',{method:'POST',status:[200,202],headers})
    if(result.purgePending) {
      let done=false
      for(let i=0;i<10 && !done;i++) done=(await cron('manual purge continuation')).rooms>0
      assert.ok(done)
    }
    assert.equal((await inRoom(room,'confirm gone','/delete')).state,'gone')
  }
  if (viewers) {
    const namespace = await runtime.getDurableObjectNamespace('ROOM_SYNC', 'replay')
    const hubs = [...early,...late].map(room => namespace.get(namespace.idFromName(room.path.split('/').pop())))
    const states = () => Promise.all(hubs.map(async hub => (await hub.fetch('https://fixture/__test/terminal-state')).json()))
    const before = await states()
    let repairs = 0
    for (const [i,state] of before.entries()) {
      if (state.alarm !== null && state.sockets > 0) {
        assert.equal((await hubs[i].fetch('https://fixture/__test/terminal-repair')).status,204)
        repairs++
      }
    }
    for (const ws of channels) if (ws.readyState === 1) ws.close(1000)
    const deadline = Date.now() + 60000
    while (true) {
      const closed = await meterDB.prepare('SELECT closes FROM totals').first('closes')
      assert.ok(closed <= liveTotals.upgrades, 'close handler counted twice')
      if (closed === liveTotals.upgrades) {
        const terminal = await states()
        if (terminal.every(state => state.sockets === 0 && !state.checkpoint && state.alarm === null)) {
          liveTotals.terminal = { hubs:hubs.length,callbacks:closed,forcedDueRepairs:repairs,
            sockets:0,alarms:0,checkpoints:0,closingClientWrappers:channels.filter(ws => ws.readyState === 2).length }
          break
        }
      }
      assert.ok(Date.now() < deadline, 'all accepted sockets must finish their actual close callbacks')
      await sleep(10)
    }
  }
  await completeSchedule('B')
  await checkpointLive('B')
  const gone=await checkpoint('after purge')
  for(const table of roomTables) assert.equal(gone[table],0,table)
  // Measure later counter retention separately from either cohort day.
  period='maintenance'
  await db.prepare('UPDATE room_creation_days SET utc_day=utc_day-10').run()
  if(beta) await db.prepare('UPDATE room_creator_cooldowns SET expires_at=unixepoch()').run()
  else await db.prepare('UPDATE room_use_days SET utc_day=utc_day-10').run()
  await db.prepare('UPDATE foreign_room_holds SET until_at=unixepoch()').run()
  await cron('expired ledger cleanup')
  const end=await checkpoint('after counter retention')
  for(const table of ledgers.slice(0,3)) assert.equal(end[table],0,table)
  assert.deepEqual(await select('PRAGMA foreign_key_check'),[])
  if (viewers) {
    const storage = await meterDB.prepare('SELECT op,n FROM storage_calls ORDER BY op').all()
    liveTotals.storageCalls=Object.fromEntries(storage.results.map(row=>[row.op,row.n]))
    liveTotals.alarmSamples=(await meterDB.prepare('SELECT * FROM alarm_samples ORDER BY reads,writes').all()).results
    const stats = await meterDB.prepare('SELECT * FROM totals').first()
    Object.assign(liveTotals,{doReads:stats.reads,doWrites:stats.writes,alarms:stats.alarms,invocations:stats.invocations,closes:stats.closes,alarmReads:stats.alarmReads,alarmWrites:stats.alarmWrites})
    Object.assign(liveTotals, { doAttempts:stats.attempts,doCovered:stats.covered,doUnknown:stats.attempts-stats.covered,
      upgradeUnknown:liveTotals.upgradeAttempts-liveTotals.upgradeCovered,alarmAttempts:stats.alarmAttempts,alarmCovered:stats.alarmCovered,
      messages:stats.messages,errors:stats.errors })
    for (const [key,value] of Object.entries(stats)) assert.equal(value,liveCheckpoints.B[key], 'late DO activity: ' + key)
    assert.equal(stats.closes,liveTotals.upgrades)
    assert.ok(stats.attempts >= stats.covered && liveTotals.upgradeAttempts >= liveTotals.upgradeCovered)
    const expectedFrames = viewers * 171 * groupSize * 2
    if (stress) assert.ok(liveTotals.frames >= expectedFrames, 'late claims can add a broadcast')
    else assert.equal(liveTotals.frames, expectedFrames)
  }
  const keys=['calls','attempts','covered','reads','writes','sessionWrites','responseBytes','sqlResultBytes']
  function total(list) {
    return {http:list.filter(r=>!r.cron).length,cron:list.filter(r=>r.cron).length,
      httpBodyBytes:list.reduce((n,r)=>n+(r.cron ? 0 : r.responseBytes),0),
      ...Object.fromEntries(keys.map(k=>[k,list.reduce((n,r)=>n+r[k],0)]))}
  }
  const group = key=>Object.fromEntries([...new Set(raw.map(r=>r[key]))].map(v=>[v,total(raw.filter(r=>r[key]===v))]))
  assert.equal(git('rev-parse','HEAD'),head)
  const result = { head,tree,harnessSha256,mode,beta,viewers,variant,stage,liveTotals,liveCheckpoints,groupSize,people,slots,replacements,edits,
    globalLimit:5,migrations:migrations.length,node:process.version,platform:process.platform,miniflare:require('miniflare/package.json').version,
    wrangler:require('wrangler/package.json').version,checkpoints,byPeriod:group('period'),byAction:group('action'),total:total(raw),raw }
  writeFileSync(output,JSON.stringify(result))
  console.log(JSON.stringify({mode,beta,byPeriod:result.byPeriod,total:result.total}))
}
