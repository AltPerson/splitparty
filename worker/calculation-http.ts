import { authenticatedSession, explicitReadActivity } from './session-auth'
import type { WorkerEnv } from './environment'
import { apiError, expectedGuestError, financialProtocolError, financialReply, requestGuard, validId } from './http-security'
import { readCalculation } from './calculation-store'

export function calculationRoute(path: string) {
  return path.match(/^\/api\/rooms\/([^/]+)\/(calculations|balances|summary|personal|payments|payment-history)(?:\/[^/]+)?$/)
}

export async function handleCalculation(request: Request, url: URL, route: RegExpMatchArray, env?: WorkerEnv) {
  const [,room,resource]=route
  if (resource!=='calculations') return apiError(410,'financial_feature_retired')
  const rejected=requestGuard(request,url,'GET',env?.ALLOW_LOCAL_HTTP)
  if (rejected) return rejected
  if (!env?.DB) return apiError(503,'identity_unavailable')
  try {
    if (!validId(room) || url.pathname !== '/api/rooms/' + room + '/calculations') return apiError(404,'room_not_found')
    const session = await authenticatedSession(request, url, env, { renew: explicitReadActivity(request, url) })
    if (!session) return apiError(401,'session_required')
    const mismatch=expectedGuestError(request,session.guestId) ?? financialProtocolError(request)
    if (mismatch) return mismatch
    const snapshot=await readCalculation(env.DB,room,session,url.searchParams.get('knownCalculation'))
    return snapshot ? financialReply(snapshot) : apiError(404,'room_not_found')
  } catch {
    return apiError(500,'calculation_read_failed')
  }
}
