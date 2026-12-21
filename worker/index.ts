import { handleGuest, isGuestRoute } from './identity/guest-http'
import type { WorkerEnv } from './environment'
import { handleRoom, roomRoute } from './rooms/room-http'
import { expenseRoute, handleExpense } from './expenses/expense-http'
import { handleSettlement, settlementRoute } from './settlements/settlement-http'
import { handleCalculation, calculationRoute } from './calculations/calculation-http'
import { privateHeaders } from './http/http-security'
import { cleanupExpiredRooms } from './cleanup/room-cleanup'
import { cleanupExpiredCredentials } from './cleanup/credential-cleanup'
import { cleanupOrphanGuests } from './cleanup/guest-cleanup'
import { handleRoomSync, notifyRoom, roomSyncRoute } from './realtime/room-sync-http'
import type { NotificationContext } from './realtime/room-sync-http'

export { RoomSync } from './realtime/room-sync'

export default {
  async scheduled(_controller: ScheduledController, env: WorkerEnv) {
    const activity = await cleanupExpiredRooms(env.DB)
    console.log('Room cleanup', activity)
    try {
      console.log('Credential cleanup', await cleanupExpiredCredentials(env.DB))
    } catch {
      console.error('Credential cleanup failed')
    }
    try {
      console.log('Orphan guest cleanup', await cleanupOrphanGuests(env.DB))
    } catch {
      console.error('Orphan guest cleanup failed')
    }
  },
  async fetch(request: Request, env?: WorkerEnv, ctx?: NotificationContext): Promise<Response> {
    const url = new URL(request.url)
    const syncRoom = roomSyncRoute(url.pathname)
    if (syncRoom !== undefined) return handleRoomSync(request, url, syncRoom, env)
    const result = await dispatch(request, url, env)
    if (result instanceof Response) return result
    if (result.roomToNotify) await notifyRoom(result.roomToNotify, env, ctx)
    return result.response
  },
} satisfies ExportedHandler<WorkerEnv>

function dispatch(request: Request, url: URL, env?: WorkerEnv) {
  if (isGuestRoute(url.pathname)) return handleGuest(request, url, url.pathname, env)
  const calculation = calculationRoute(url.pathname)
  if (calculation) return handleCalculation(request, url, calculation, env)
  const settlement = settlementRoute(url.pathname)
  if (settlement) return handleSettlement(request, url, settlement, env)
  const expense = expenseRoute(url.pathname)
  if (expense) return handleExpense(request, url, expense, env)
  const room = roomRoute(url.pathname)
  if (room) return handleRoom(request, url, room, env)
  if (url.pathname !== '/api/health') {
    return Response.json({ error: 'Not found' }, { status: 404, headers: privateHeaders })
  }

  if (request.method !== 'GET') {
    return Response.json({ error: 'Method not allowed' }, {
      status: 405,
      headers: { ...privateHeaders, Allow: 'GET' },
    })
  }

  return Response.json({ status: 'ok' }, {
    headers: privateHeaders,
  })
}
