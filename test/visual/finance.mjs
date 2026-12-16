import { expenseCreateProtocol, financialProtocol, financialProtocolHeader } from '../../domain/financial-protocol.ts'

// Fixture POSTs create distinct purchases. Browser retries keep the application's own key.
export async function financeHeaders(actor, origin, path, method) {
  if (method !== 'POST' || !path.endsWith('/expenses')) {
    return { Origin: origin, [financialProtocolHeader]: financialProtocol }
  }
  const { guestId } = await (await actor.request.get(origin + '/api/session')).json()
  const { room } = await (await actor.request.get(origin + path.slice(0, -'/expenses'.length))).json()
  return {
    Origin: origin,
    [financialProtocolHeader]: expenseCreateProtocol,
    'Idempotency-Key': globalThis.crypto.randomUUID(),
    'X-Expected-Guest-Id': guestId,
    'X-Membership-Version': String(room.membershipVersion),
    'X-Roster-Version': String(room.rosterVersion),
  }
}
