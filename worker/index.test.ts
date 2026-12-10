import { describe, expect, it } from 'vitest'
import worker from './index'

describe('health API', () => {
  it('reports liveness as JSON without caching it', async () => {
    const response = await worker.fetch(new Request('https://example.test/api/health'))

    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toContain('application/json')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer')
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
    await expect(response.json()).resolves.toEqual({ status: 'ok' })
  })

  it('returns 404 for unknown API routes', async () => {
    const response = await worker.fetch(new Request('https://example.test/api/missing'))

    expect(response.status).toBe(404)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer')
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
    await expect(response.json()).resolves.toEqual({ error: 'Not found' })
  })

  it('advertises GET when rejecting an unsupported method', async () => {
    const response = await worker.fetch(new Request('https://example.test/api/health', {
      method: 'POST',
    }))

    expect(response.status).toBe(405)
    expect(response.headers.get('Allow')).toBe('GET')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer')
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
    await expect(response.json()).resolves.toEqual({ error: 'Method not allowed' })
  })
})
