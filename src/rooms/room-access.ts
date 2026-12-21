import { ApiError } from '../transport/api'

// Both outcomes hide the room. Only a confirmed loss invalidates an unfinished purchase.
export function roomAccessFailure(error: unknown) {
  if (!(error instanceof ApiError)) return
  if (error.code === 'identity_changed' ||
      (error.status === 404 && error.code === 'room_not_found') ||
      (error.status === 401 && error.code === 'session_required')) return 'confirmed-loss'
  if ([401, 403, 404].includes(error.status)) return 'denied'
}
