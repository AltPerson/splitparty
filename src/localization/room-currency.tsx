import { createContext, useContext } from 'react'
import { defaultRoomCurrency, roomCurrencies } from '../../domain/room-currency'
import type { RoomCurrency } from '../../domain/room-currency'

const whole = new Intl.NumberFormat('uk-UA', { maximumFractionDigits: 0 })
const decimal = new Intl.NumberFormat('uk-UA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
export function formatAmount(minorUnits: number) {
  const number = minorUnits % 100 === 0 ? whole : decimal
  return `${minorUnits < 0 ? '−' : ''}${number.format(Math.abs(minorUnits) / 100)}`
}

export function money(minorUnits: number, currency: RoomCurrency = defaultRoomCurrency) {
  return `${formatAmount(minorUnits)}\u00a0${roomCurrencies[currency].symbol}`
}

export const RoomCurrencyContext = createContext<RoomCurrency>(defaultRoomCurrency)

export function useRoomCurrency() {
  return useContext(RoomCurrencyContext)
}

export function useRoomMoney() {
  const currency = useRoomCurrency()
  return (minorUnits: number) => money(minorUnits, currency)
}
