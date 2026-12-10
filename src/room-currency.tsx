import { createContext, useContext } from 'react'
import { defaultRoomCurrency } from '../domain/room-currency'
import type { RoomCurrency } from '../domain/room-currency'
import { money } from './demo'

export const RoomCurrencyContext = createContext<RoomCurrency>(defaultRoomCurrency)

export function useRoomCurrency() {
  return useContext(RoomCurrencyContext)
}

export function useRoomMoney() {
  const currency = useRoomCurrency()
  return (minorUnits: number) => money(minorUnits, currency)
}
