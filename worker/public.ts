import worker from './index'
import type { GuestEnv } from './guest-http'

export { RoomSync } from './index'

type PublicEnv = GuestEnv & { ASSETS: Fetcher }

export default {
  scheduled: worker.scheduled,
  async fetch(request: Request, env: PublicEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    const workersDev = url.hostname.endsWith('.workers.dev')
    if (workersDev && url.protocol === 'http:') {
      url.protocol = 'https:'
      return new Response(null, {
        status: 308,
        headers: { Location: url.href, 'Cache-Control': 'no-store' },
      })
    }

    const api = url.pathname === '/api' || url.pathname.startsWith('/api/')
    const response = api ? await worker.fetch(request, env, ctx) : await env.ASSETS.fetch(request)
    if (!workersDev || url.protocol !== 'https:' || response.status === 101) return response

    const headers = new Headers(response.headers)
    headers.set('Strict-Transport-Security', 'max-age=31536000')
    // The shared asset policy allows same-origin fetches. Allow the exact WebSocket origin as well.
    const csp = headers.get('Content-Security-Policy')
    if (!api && csp) {
      headers.set('Content-Security-Policy', csp.replace(
        /(^|;\s*)connect-src 'self'(?=;|$)/,
        `$1connect-src 'self' wss://${url.host}`,
      ))
    }
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  },
} satisfies ExportedHandler<PublicEnv>
