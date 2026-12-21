import { expect, it } from 'vitest'
import { ApiError } from '../transport/api'
import { roomAccessFailure } from './room-access'

it.each([
  [401, 'session_required'],
  [404, 'room_not_found'],
  [409, 'identity_changed'],
] as const)('confirms loss of room access for %i %s', (status, code) => {
  expect(roomAccessFailure(new ApiError(status, code))).toBe('confirmed-loss')
})

it.each([
  [401, 'http_error'],
  [403, 'session_required'],
  [404, 'http_error'],
] as const)('blocks %i %s without discarding the purchase', (status, code) => {
  expect(roomAccessFailure(new ApiError(status, code))).toBe('denied')
})

it('keeps a cached room usable after a service or read limit failure', () => {
  expect(roomAccessFailure(new ApiError(503, 'http_error'))).toBeUndefined()
  expect(roomAccessFailure(new ApiError(429, 'read_limited'))).toBeUndefined()
})
