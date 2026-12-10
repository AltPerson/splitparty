import assert from 'node:assert/strict'
import console from 'node:console'
import { readFileSync } from 'node:fs'
import process from 'node:process'

const [small, limit, attempt] = process.argv.slice(2)
assert.ok(small && limit && attempt, 'Provide small/typical, boundary, and attempt JSON files.')
const load = (file) => JSON.parse(readFileSync(file, 'utf8'))
const samples = [...load(small), ...load(limit)].filter(({ config }) => !config.name.startsWith('selection-'))
const attemptProbe = load(attempt)
assert.ok(attemptProbe.expiry, 'Provide the revised attempt trace with expiry measurements.')
const keys = ['invocations', 'reads', 'writes']
const combine = (left, right, op) => Object.fromEntries(keys.map((key) => [key, op(left[key], right[key])]))
const add = (a, b) => combine(a, b, (x, y) => x + y)
const multiply = (a, multiplier) => Object.fromEntries(keys.map((key) => [key, a[key] * multiplier]))
const sum = (rows) => ({
  invocations: rows.length,
  reads: rows.reduce((sum, row) => sum + row.reads, 0),
  writes: rows.reduce((sum, row) => sum + row.writes, 0),
})
const envelope = (rows) => ({
  invocations: 1,
  reads: Math.max(0, ...rows.map((row) => row.reads)),
  writes: Math.max(0, ...rows.map((row) => row.writes)),
})

const ceilings = { invocations: 70_000, reads: 3_500_000, writes: 70_000 }
const sharedReserve = { invocations: 5_000, reads: 500_000, writes: 10_000 }
const cronTicks = 288
const activeRevisits = 120
const historyRevisits = 30
const calculationRevisits = 15
const previews = 30
const refusedAttempts = 60
const abandonedCyclesPerSuccess = 2
const carriedPurge = 1
const rows = samples.map(({config, raw, visits, counters}) => {
  const inPhase = (phase) => raw.filter((row) => row.phase === phase)
  const action = (...names) => raw.filter((row) => names.includes(row.action))
  const journey = raw.filter(({phase,action}) => (['active','completion'].includes(phase) || phase.startsWith('calculation:'))
    && action !== 'calculationRefresh' && action !== 'editBudgetRefused')
  const active = sum(journey)
  const maximumRefusalProxy = envelope(journey)
  const abandoned = sum(inPhase('abandoned').filter(({action})=>action.startsWith('abandoned')))
  const abandonPerCycle = {
    invocations: Math.ceil(abandoned.invocations / 5),
    reads: Math.ceil(abandoned.reads / 5),
    writes: Math.ceil(abandoned.writes / 5),
  }
  // Charge elapsed renewals separately from the heaviest observed business shape.
  // Each constituent request may cross a clock second (conservative upper bound).
  function elapsed(label, names) {
    const [after] = action('timed'+label+'Elapsed')
    const [burst] = action('timed'+label+'Burst')
    assert.ok(after?.session.writes > 0 && burst?.session.writes === 0, 'Missing matched session samples for '+label)
    const business = action(...names).concat(after,burst).map(row => ({
      reads:row.reads-(row.authorization ?? row.session).reads, writes:row.writes-(row.authorization ?? row.session).writes,
    }))
    const high = envelope(business)
    return {invocations:1,reads:high.reads + Math.max((after.authorization ?? after.session).reads,(burst.authorization ?? burst.session).reads),writes:high.writes + after.session.writes}
  }
  const coordinated = action('wakeSync','postWriteSync').length > 0
  const revisit = coordinated ? elapsed('Sync',['wakeSync','postWriteSync'])
    : add(elapsed('Room',['wakeRoom','postWriteRoom']),elapsed('Expenses',['wakeExpenses','postWriteExpenses']))
  const optional = [
    multiply(revisit, activeRevisits),
    multiply(elapsed('History',['wakeRounds','historyReopen','postFinalizeRounds']), action('postWriteSync').length ? historyRevisits : activeRevisits),
    multiply(elapsed('Calculation',['calculationRefresh']), calculationRevisits),
    multiply(elapsed('Preview',['preview']), previews),
  ].reduce(add)
  const guard = {...envelope([attemptProbe.initial, attemptProbe.final, attemptProbe.reset]), invocations:0}
  const baseWork = add(add(active,optional),multiply(abandonPerCycle,abandonedCyclesPerSuccess))
  const admitted = add(baseWork,multiply(guard,baseWork.invocations))
  const refusalStress = multiply(add(maximumRefusalProxy,guard),refusedAttempts)
  const perCohortRoom = add(admitted,refusalStress)
  const purge = sum(inPhase('purge'))
  const emptyCron = sum(action('emptyPurge'))
  assert.equal(action('retainedCounterExpiry').length,1)
  const attemptMaintenance = multiply({...attemptProbe.expiry,invocations:1},1+abandonedCyclesPerSuccess)
  const maintenance = add(sum(action('retainedCounterExpiry')),attemptMaintenance)
  const closeAndMaintain = add(purge,maintenance)
  const fixed = add(add(sharedReserve,multiply(emptyCron,cronTicks)),multiply(closeAndMaintain,carriedPurge))
  const twoCohorts = multiply(add(perCohortRoom,closeAndMaintain),2)
  const guardOnlyWithRejections = multiply(add(add(admitted,closeAndMaintain),
    multiply({...attemptProbe.refused,invocations:1},refusedAttempts)),2)
  const capacities = (work) => Object.fromEntries(keys.map((key) => [key,
    Math.max(0,Math.floor((ceilings[key]-fixed[key])/work[key])),
  ]))
  const caps = capacities(twoCohorts)
  const measuredRefusalCaps = capacities(guardOnlyWithRejections)
  const start = action('beforeRoom')[0]?.dbBytes
  const end = action('afterRoom')[0]?.dbBytes
  const dbGrowth = Number.isSafeInteger(start) && Number.isSafeInteger(end) ? Math.max(0,end-start) : null
  const storagePerRoom = Math.max(4_000_000, dbGrowth ?? 0)
  caps.storage = Math.floor(((350_000_000-100_000_000)/storagePerRoom-carriedPurge)/2)
  const payloads = Object.fromEntries(Object.keys(visits).map((role) => {
    const {bytes,reads,writes,calls,elapsed} = inPhase('calculation:'+role).find(({action})=>action==='calculationOpen')
    return [role, {bytes,reads,writes,calls,elapsed}]
  }))
  return {config,counters,active,purge,emptyCron,maintenance,guardOnlyWithRejections,abandonPerCycle,payloads,visits,dbGrowth,optional,refusalStress,perCohortRoom,fixed,twoCohorts,
    candidate:Math.min(...Object.values(caps)),caps,measuredRefusalCaps,
    meteringGaps:raw.filter((row)=>row.attempts!==row.covered).map(({action,status,attempts,covered})=>({action,status,attempts,covered})),
  }
})
console.log(JSON.stringify({ceilings,sharedReserve,cronTicks,activeRevisits,historyRevisits,calculationRevisits,previews,refusedAttempts,
  abandonedCyclesPerSuccess,carriedPurge,rows},null,2))
