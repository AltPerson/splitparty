import { roomLifetimeSeconds } from '../domain/room-capacity'

const day = 86_400
export const retentionGraceSeconds = day
export const sessionIdleSeconds = 2 * day
export const sessionAbsoluteSeconds = 7 * day
export const legacyRecoverySeconds = 2 * day
export const profileAccessSeconds = 60
export const rotationWindowSeconds = roomLifetimeSeconds + 60

const cutover = '(SELECT started_at FROM guest_retention_cutover WHERE id = 1)'
export const oldSession = (row: string) => `${row}.absolute_expires_at - ${row}.created_at > ${sessionAbsoluteSeconds}`
// Old credentials get at most two days from the additive cutover, without
// resurrecting sessions that already reached either stored deadline.
export const sessionAbsoluteExpiry = (row: string) => `CASE WHEN ${oldSession(row)}
  THEN MIN(${row}.absolute_expires_at, ${cutover} + ${sessionIdleSeconds}) ELSE ${row}.absolute_expires_at END`

export const sessionExpiry = (row: string) => `MIN(${row}.idle_expires_at, (${sessionAbsoluteExpiry(row)}))`
export const activeSession = (row: string, clock = 'unixepoch()') =>
  `${row}.revoked_at IS NULL AND (${sessionExpiry(row)}) > ${clock}`

// A legacy link previously using 90 days gets a bounded cutover window too.
// Short profile credentials retain their existing effective deadline.
export const accessExpiry = (row: string) => `CASE WHEN ${row}.credential_id IS NOT NULL
  THEN MIN(${row}.expires_at, ${row}.created_at + ${profileAccessSeconds})
  WHEN ${row}.expires_at - ${row}.created_at > ${legacyRecoverySeconds}
  THEN MIN(${row}.expires_at, ${cutover} + ${legacyRecoverySeconds}) ELSE ${row}.expires_at END`
