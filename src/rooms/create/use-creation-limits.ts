import { useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ApiError } from '../../transport/api'
import { readRoomAllowance, readRoomCreationAvailability } from '../api/creation-limits'
import { allowanceKey, guestSession, queryClient, roomsKey } from '../../identity/guest-session'
import { useApiCopy, useCopy } from '../../localization/language'

export const creationAvailabilityKey = ['room-creation-availability'] as const

function useRoomAllowance(guest: string) {
  const allowance = useQuery({
    queryKey: allowanceKey(guest),
    enabled: Boolean(guest),
    retry: false,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    queryFn: ({ signal }) => guestSession.scoped(guest, actor => readRoomAllowance(actor, signal), signal),
  })
  const resetAt = allowance.data?.resetAt
  useEffect(() => {
    if (!guest || !resetAt) return
    const remaining = resetAt * 1000 - Date.now()
    if (remaining <= 0) return
    const timer = window.setTimeout(() => {
      void queryClient.invalidateQueries({ queryKey: allowanceKey(guest) })
      void queryClient.invalidateQueries({ queryKey: roomsKey(guest) })
    }, remaining + 1000)
    return () => window.clearTimeout(timer)
  }, [guest, resetAt])
  return allowance
}

function useRoomCreationAvailability(enabled: boolean) {
  const availability = useQuery({
    queryKey: creationAvailabilityKey,
    queryFn: ({ signal }) => readRoomCreationAvailability(signal),
    enabled,
    retry: false,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  })
  const resetAt = availability.data?.available === false ? availability.data.resetAt : undefined
  useEffect(() => {
    if (!enabled || resetAt === undefined) return
    const timer = window.setTimeout(() => void queryClient.invalidateQueries({ queryKey: creationAvailabilityKey }),
      Math.max(0, resetAt * 1000 - Date.now() + 1000))
    return () => window.clearTimeout(timer)
  }, [enabled, resetAt])
  return availability
}

export function useCreationLimits(guest: string | null | undefined, checkAvailability: boolean) {
  const copy = useCopy()
  const { apiMessage, roomCreationBudgetMessage } = useApiCopy()
  const allowance = useRoomAllowance(guest ?? '')
  const availability = useRoomCreationAvailability(checkAvailability)

  function blockingReason() {
    if (allowance.data?.remaining === 0) {
      return {
        label: copy('Твій ліміт вичерпано', 'Your limit has been reached'),
        description: apiMessage(new ApiError(429, 'room_day_used', allowance.data.resetAt * 1000)),
      }
    }
    if (availability.data?.available === false) {
      return {
        label: copy('Спільний ліміт вичерпано', 'The shared limit has been reached'),
        description: roomCreationBudgetMessage(availability.data.resetAt * 1000),
      }
    }
  }

  return { allowance, availability, creationUnavailable: blockingReason() }
}
