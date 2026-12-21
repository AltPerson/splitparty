import { onlineManager } from '@tanstack/react-query'
import { ApiError } from '../transport/api'

// A shared query can pause before its HTTP timeout starts. Stop waiting in the
// UI on disconnect, without cancelling room synchronization for other views.
export async function readWhileOnline<T>(read: (signal: AbortSignal) => Promise<T>) {
  // Only Query's pause state blocks the read. The browser can report offline on a working connection.
  if (!onlineManager.isOnline()) throw new ApiError(0, 'network_failure')
  const controller = new AbortController()
  const unsubscribe = onlineManager.subscribe(online => {
    if (!online) controller.abort(new ApiError(0, 'network_failure'))
  })
  try {
    const offline = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
    })
    return await Promise.race([read(controller.signal), offline])
  } finally { unsubscribe() }
}
