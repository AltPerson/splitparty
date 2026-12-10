export const roomCurrencies = {
  UAH: { name: 'Гривня', nameEn: 'Ukrainian hryvnia', symbol: '₴', fraction: 'коп.', fractionEn: 'kop.' },
  EUR: { name: 'Євро', nameEn: 'Euro', symbol: '€', fraction: 'цент.', fractionEn: 'ct.' },
  USD: { name: 'Долар США', nameEn: 'US dollar', symbol: '$', fraction: 'цент.', fractionEn: '¢' },
  PLN: { name: 'Польський злотий', nameEn: 'Polish złoty', symbol: 'zł', fraction: 'грош.', fractionEn: 'gr.' },
} as const

export type RoomCurrency = keyof typeof roomCurrencies
export const defaultRoomCurrency: RoomCurrency = 'UAH'

export function isRoomCurrency(value: unknown): value is RoomCurrency {
  return typeof value === 'string' && Object.hasOwn(roomCurrencies, value)
}
