// Test-only counters survive hibernation; their bookkeeping is outside business D1.
import identity from '../identity/worker'
import { AsyncLocalStorage } from 'node:async_hooks'
import realtime, { countedStorageState, counters, measured } from './worker'
import { RoomSync } from '../../worker/realtime/room-sync'
import type { WorkerEnv } from '../../worker/environment'

type Env = WorkerEnv & { METER: D1Database }
type Activity = ReturnType<typeof counters> & { storageCalls: Record<string, number> }
type Kind = 'fetch' | 'alarm' | 'close' | 'message' | 'error'

export class TestRoomSync extends RoomSync {
  private readonly scope: AsyncLocalStorage<Activity>

  constructor(private readonly fixtureState: DurableObjectState, private readonly bindings: Env) {
    const scope = new AsyncLocalStorage<Activity>()
    const current = () => {
      const activity = scope.getStore()
      if (!activity) throw new Error('Unattributed room benchmark operation')
      return activity
    }
    super(countedStorageState(fixtureState, () => current().storageCalls), { ...bindings, DB: measured(bindings.DB, current) })
    this.scope = scope
  }

  // Meter actual calls in their handler's async context. Overlapping callbacks
  // and a hibernated object's next generation never share mutable counters.
  private track<T>(kind: Kind, handler: () => Promise<T>) {
    const activity: Activity = { ...counters(), storageCalls: {} }
    return this.scope.run(activity, async () => {
      try { return await handler() }
      finally {
        const { attempts, covered, reads, writes, storageCalls } = activity
        const alarm = kind === 'alarm'
        await this.bindings.METER.batch([
          this.bindings.METER.prepare(`UPDATE totals SET reads=reads+?,writes=writes+?,attempts=attempts+?,covered=covered+?,
            alarms=alarms+?,invocations=invocations+?,closes=closes+?,messages=messages+?,errors=errors+?,
            alarmReads=alarmReads+?,alarmWrites=alarmWrites+?,alarmAttempts=alarmAttempts+?,alarmCovered=alarmCovered+?`)
            .bind(reads,writes,attempts,covered,Number(alarm),Number(alarm || kind === 'fetch'),Number(kind === 'close'),
              Number(kind === 'message'),Number(kind === 'error'),alarm ? reads : 0,alarm ? writes : 0,alarm ? attempts : 0,alarm ? covered : 0),
          ...(alarm ? [this.bindings.METER.prepare(
            'INSERT INTO alarm_samples(reads,writes,n) VALUES(?,?,1) ON CONFLICT(reads,writes) DO UPDATE SET n=n+1'
          ).bind(reads,writes)] : []),
          ...Object.entries(storageCalls).map(([operation, count]) => this.bindings.METER.prepare(
            'INSERT INTO storage_calls(op,n) VALUES(?,?) ON CONFLICT(op) DO UPDATE SET n=n+excluded.n'
          ).bind(operation,count)),
        ])
      }
    })
  }

  override async fetch(request: Request) {
    // Only the local test runner calls these directly on the namespace. Inspect
    // underlying state without charging fixture storage reads to the application.
    const path = new URL(request.url).pathname
    if (path === '/__test/terminal-repair') {
      await this.alarm()
      return new Response(null, { status: 204 })
    }
    if (path === '/__test/terminal-state') return Response.json({
      sockets: this.fixtureState.getWebSockets().length,
      checkpoint: Boolean(await this.fixtureState.storage.get('checkpoint')),
      alarm: await this.fixtureState.storage.getAlarm(),
    })
    return this.track('fetch', () => super.fetch(request))
  }
  override webSocketClose(socket: WebSocket) { return this.track('close', () => super.webSocketClose(socket)) }
  override webSocketError(socket: WebSocket) { return this.track('error', () => super.webSocketError(socket)) }
  override webSocketMessage(socket: WebSocket) { return this.track('message', () => super.webSocketMessage(socket)) }
  override alarm() { return this.track('alarm', () => super.alarm()) }
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname
    if (path.endsWith('/live')) return realtime.fetch(request, env, ctx)
    return identity.fetch(request, env)
  },
} satisfies ExportedHandler<Env>
