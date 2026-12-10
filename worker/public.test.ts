import { describe, expect, it, vi } from 'vitest'
import worker from './public'

const origin = 'https://app.splitparty.workers.dev'

function setup() {
  const asset = vi.fn(async () => new Response('asset', {
    headers: {
      'Content-Security-Policy': "connect-src 'self'; frame-ancestors 'none'",
      'Cache-Control': 'public, max-age=0, must-revalidate',
    },
  }))
  const env = { ASSETS: { fetch: asset } } as unknown as Parameters<typeof worker.fetch>[1]
  const ctx = {} as ExecutionContext
  return { asset, fetch: (url: string, init?: RequestInit) => worker.fetch(new Request(url, init), env, ctx) }
}

describe('public workers.dev transport', () => {
  it.each(['/', '/rooms/example', '/assets/app.js', '/api/health'])('redirects HTTP before routing %s', async (path) => {
    const { asset, fetch } = setup()
    const response = await fetch(`http://app.splitparty.workers.dev${path}?locale=uk`)
    expect(response.status).toBe(308)
    expect(response.headers.get('Location')).toBe(`${origin}${path}?locale=uk`)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.has('Strict-Transport-Security')).toBe(false)
    expect(asset).not.toHaveBeenCalled()
  })

  it('adds HSTS to HTTPS asset responses and allows the exact realtime origin', async () => {
    const { fetch } = setup()
    const response = await fetch(`${origin}/`)
    expect(response.headers.get('Strict-Transport-Security')).toBe('max-age=31536000')
    expect(response.headers.get('Content-Security-Policy')).toBe(
      "connect-src 'self' wss://app.splitparty.workers.dev; frame-ancestors 'none'",
    )
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate')
    expect(await response.text()).toBe('asset')
  })

  it.each([['/api/health', 200], ['/api/missing', 404]])('preserves API routing and headers on %s', async (path, status) => {
    const { asset, fetch } = setup()
    const response = await fetch(`${origin}${path}`)
    expect(response.status).toBe(status)
    expect(response.headers.get('Strict-Transport-Security')).toBe('max-age=31536000')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(asset).not.toHaveBeenCalled()
  })

  it('keeps the local HTTP health check usable', async () => {
    const { fetch } = setup()
    const response = await fetch('http://localhost/api/health')
    expect(response.status).toBe(200)
    expect(response.headers.has('Strict-Transport-Security')).toBe(false)
  })
})
