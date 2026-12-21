// Local-only fixture. Never used by a deployable Wrangler configuration.
import app from '../../worker/index'
import { RoomSync } from '../../worker/realtime/room-sync'
import type { WorkerEnv } from '../../worker/environment'

export const counters = () => ({ attempts: 0, covered: 0, reads: 0, writes: 0, sessionWrites: 0 })
type Meter = ReturnType<typeof counters>

export function measured(db: D1Database, current: () => Meter): D1Database {
  const statements = new WeakMap<object, { statement: D1PreparedStatement; sql: string }>()
  const record = (meter: Meter, result: D1Result, sql: string) => {
    if (typeof result.meta?.rows_read !== 'number' || typeof result.meta?.rows_written !== 'number') return
    meter.covered++
    meter.reads += result.meta.rows_read
    meter.writes += result.meta.rows_written
    if (/^UPDATE guest_sessions\s+SET idle_expires_at/i.test(sql.trim())) meter.sessionWrites += result.meta.rows_written
  }
  function wrap(statement: D1PreparedStatement, sql: string) {
    const execute = async (method: 'all' | 'run') => {
      const meter = current()
      meter.attempts++
      const result = await statement[method]()
      record(meter, result, sql)
      return result
    }
    const value = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
      all: () => execute('all'), run: () => execute('run'),
      async first(column?: string) {
        const row = (await execute('all')).results[0]
        return column ? row?.[column] ?? null : row ?? null
      },
    }
    statements.set(value, { statement, sql })
    return value
  }
  return {
    prepare: (sql: string) => wrap(db.prepare(sql), sql),
    async batch(batch: object[]) {
      const meter = current()
      meter.attempts += batch.length
      const entries = batch.map(entry => {
        const item = statements.get(entry)
        if (!item) throw new Error('Unmetered fixture statement')
        return item
      })
      const results = await db.batch(entries.map(entry => entry.statement))
      results.forEach((result, i) => record(meter, result, entries[i].sql))
      return results
    },
  } as unknown as D1Database
}

// Count calls to production DO storage. Diagnostic reads use the original state.
export function countedStorageState(state: DurableObjectState, current: () => Record<string, number>) {
  const storage = new Proxy(state.storage, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        const key = String(property)
        const operations = current()
        operations[key] = (operations[key] ?? 0) + 1
        return Reflect.apply(value, target, args)
      }
    },
  })
  return new Proxy(state, {
    get(target, property) {
      if (property === 'storage') return storage
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

export class TestRoomSync extends RoomSync {
  private storageCalls: Record<string, number>
  private fixtureState: DurableObjectState
  private fixtureMeter: Meter
  private invocations = { fetch: 0, alarm: 0 }
  private generation = crypto.randomUUID()

  constructor(state: DurableObjectState, env: WorkerEnv) {
    const meter = counters()
    const operations: Record<string, number> = {}
    super(countedStorageState(state, () => operations), { ...env, DB: measured(env.DB, () => meter) })
    this.storageCalls = operations
    this.fixtureState = state
    this.fixtureMeter = meter
  }

  override async fetch(request: Request) {
    const path = new URL(request.url).pathname
    if (path === '/__test/repair') await this.alarm()
    if (path === '/__test/repair' || path === '/__test/stats') {
      return Response.json({ ...this.fixtureMeter, storageCalls: this.storageCalls, invocations: this.invocations,
        generation: this.generation, sockets: this.fixtureState.getWebSockets().length,
        socketStates: this.fixtureState.getWebSockets().map(socket => socket.readyState),
        terminalSockets: this.fixtureState.getWebSockets().filter(socket => {
          const value: unknown = socket.deserializeAttachment()
          return typeof value === 'object' && value !== null && 'terminal' in value && value.terminal === true
        }).length,
        alarm: await this.fixtureState.storage.getAlarm() })
    }
    this.invocations.fetch++
    return super.fetch(request)
  }

  override async alarm() {
    this.invocations.alarm++
    return super.alarm()
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext) {
    const url = new URL(request.url)
    const control = url.pathname.match(/^\/__sync\/([0-9a-f-]{36})\/(repair|stats)$/)
    if (control && env.ROOM_SYNC) {
      return env.ROOM_SYNC.getByName(control[1]).fetch('https://room-sync.internal/__test/' + control[2])
    }
    const meter = counters()
    // Model notification loss after a real successful production mutation. D1 is unchanged.
    const scoped = { ...env, DB: measured(env.DB, () => meter),
      ...(request.headers.has('X-Test-Drop-Notify') ? { ROOM_SYNC: undefined } : {}) }
    const response = await app.fetch(request, scoped, ctx)
    const headers = new Headers(response.headers)
    headers.set('X-Test-Realtime', JSON.stringify(meter))
    // DO fetch responses have immutable headers. Preserve the upgrade when
    // attaching fixture metering instead of mutating the forwarded response.
    return new Response(response.body, { status: response.status, headers,
      ...(response.webSocket ? { webSocket: response.webSocket } : {}) })
  },
} satisfies ExportedHandler<WorkerEnv>
