import { expenseCreateProtocol, financialProtocol } from '../../domain/financial-protocol'
import { apiError } from '../http/http-security'
import type { FinancialMembership, MemberIntent } from '../rooms/room-store'

export type FinancialProtocol = typeof expenseCreateProtocol | typeof financialProtocol

function validVersion(value: string) {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value))
}

export function readFinancialIntent(
  request: Request, member: FinancialMembership, protocol: FinancialProtocol,
): MemberIntent | Response {
  const membership = request.headers.get('X-Membership-Version')
  const roster = request.headers.get('X-Roster-Version')

  const missingVersion = membership === null || roster === null
  if (protocol === expenseCreateProtocol) {
    if (!request.headers.has('X-Expected-Guest-Id')) return apiError(400, 'invalid_expected_guest')
    // For v5 an incomplete pair takes precedence over a malformed value.
    if (missingVersion) return apiError(409, 'membership_changed')
  } else if (membership === null && roster === null && !member.lifecycle_changed && member.membership_version === 0) {
    return { actorVersion: 0, rosterVersion: member.roster_version }
  }

  if ((membership !== null && !validVersion(membership)) || (roster !== null && !validVersion(roster))) {
    return apiError(400, 'invalid_body')
  }
  if (missingVersion || Number(membership) !== member.membership_version || Number(roster) !== member.roster_version) {
    return apiError(409, 'membership_changed')
  }
  return { actorVersion: member.membership_version, rosterVersion: member.roster_version }
}
