import { afterEach, expect, it, vi } from 'vitest'
import { ApiError } from '../../transport/api'
import { routeMessage } from './route-failure'

afterEach(() => { vi.restoreAllMocks() })

it.each([
  { language: 'uk', unavailable: 'Сервіс поки недоступний.', retry: 'Спробуй ще раз.',
    reopen: 'Відкрий початкове приватне посилання ще раз.', limited: 'Забагато спроб. Спробуй через 7 с.' },
  { language: 'en', unavailable: 'The service is temporarily unavailable.', retry: 'Try again.',
    reopen: 'Open the original private link again.', limited: 'Too many attempts. Try again in 7 sec.' },
] as const)('matches $language guidance to the permitted recovery action', ({ language, unavailable, retry, reopen, limited }) => {
  const reason = { error: new ApiError(503, 'service_unavailable') }
  expect(routeMessage({ reason }, language)).toBe(unavailable + ' ' + retry)
  expect(routeMessage({ reason, recovery: 'check-rooms' }, language)).toBe(unavailable + ' ' + retry)
  expect(routeMessage({ reason, recovery: 'route' }, language)).toBe(unavailable)
  expect(routeMessage({ reason, recovery: 'session' }, language)).toBe(unavailable)
  expect(routeMessage({ reason, recovery: 'reopen-original-link' }, language)).toBe(unavailable + ' ' + reopen)
  const network = { error: new ApiError(0, 'network_failure') }
  expect(routeMessage({ reason: network, recovery: 'route' }, language)).toBe(language === 'en'
    ? 'Could not connect. Check your internet connection and try again.'
    : 'Не вдалося з’єднатися. Перевір інтернет і спробуй ще раз.')

  // A caller's own text is opaque, even if it ends with the default suggestion.
  expect(routeMessage({ reason: retry, recovery: 'route' }, language)).toBe(retry)

  vi.spyOn(Date, 'now').mockReturnValue(1000)
  const throttled = { error: new ApiError(429, 'rate_limited', 8000) }
  expect(routeMessage({ reason: throttled, recovery: 'session' }, language)).toBe(limited)
  expect(routeMessage({ reason: throttled, recovery: 'reopen-original-link' }, language)).toBe(limited + ' ' + reopen)
})
