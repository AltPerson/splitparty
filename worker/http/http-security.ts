import { financialProtocol, financialProtocolHeader } from '../../domain/financial-protocol'

export const secretPattern = /^[A-Za-z0-9_-]{43}$/
export const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && idPattern.test(value)
}
export const privateHeaders = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}

export function apiError(status: number, code: string, headers: Record<string, string> = {}) {
  return Response.json({ error: { code } }, { status, headers: { ...privateHeaders, ...headers } })
}

export function reply(body: object, status = 200) {
  return Response.json(body, { status, headers: privateHeaders })
}

export function financialProtocolError(request: Request, protocol = financialProtocol) {
  if (request.headers.get(financialProtocolHeader) !== protocol) {
    return apiError(409, 'financial_client_update_required', { [financialProtocolHeader]: protocol })
  }
}

export function financialReply(body: object, status = 200, protocol = financialProtocol) {
  return Response.json(body, { status, headers: { ...privateHeaders, [financialProtocolHeader]: protocol } })
}

export function expectedGuestError(request: Request, actor: string) {
  const expected = request.headers.get('X-Expected-Guest-Id')
  if (expected === null) return
  if (!validId(expected)) return apiError(400, 'invalid_expected_guest')
  if (actor !== expected) return apiError(409, 'identity_changed')
}

export function requestGuard(request: Request, url: URL, allow: string, localFlag?: string) {
  if (!allow.split(', ').includes(request.method)) return apiError(405, 'method_not_allowed', { Allow: allow })
  const local = url.protocol === 'http:' && localFlag === 'true'
    && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !local) return apiError(403, 'https_required')
  if (request.method !== 'GET' && request.method !== 'HEAD' && request.headers.get('Origin') !== url.origin) {
    return apiError(403, 'invalid_origin')
  }
}

export async function hashSecret(secret: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret)))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function newSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function exactKeys(data: Record<string, unknown>, ...keys: string[]) {
  return Object.keys(data).length === keys.length && keys.every((key) => Object.hasOwn(data, key))
}

export async function readBody(request: Request, limit: number) {
  if (!request.body) return new Uint8Array()
  const reader = request.body.getReader()
  const bytes = new Uint8Array(limit)
  let used = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (used + value.length > bytes.length) {
      void reader.cancel().catch(() => {})
      return
    }
    bytes.set(value, used)
    used += value.length
  }
  return bytes.subarray(0, used)
}

export async function readJson(request: Request, limit: number): Promise<{ value: unknown } | Response> {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return apiError(415, 'json_required')
  }
  const bytes = await readBody(request, limit)
  if (!bytes) return apiError(413, 'body_too_large')
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes))
    return { value }
  } catch {
    return apiError(400, 'invalid_body')
  }
}
