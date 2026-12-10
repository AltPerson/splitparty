import { bilateralTransfers, expenseObligations, legacyAllocationPolicy } from '../domain/settlement'
import type { Expense } from '../domain/settlement'
import type { CalculationPair } from './api'
import { defaultRoomCurrency, roomCurrencies } from '../domain/room-currency'
import type { RoomCurrency } from '../domain/room-currency'
import welcome from './assets/art/room-welcome.webp'
import emptyExpenses from '../design/soft-gather/illustrations/empty-expenses.svg'
import emptySettlements from '../design/soft-gather/illustrations/empty-settlements.svg'

export const art = { welcome, emptyExpenses, emptySettlements }
export const roomName = 'Вихідні в Карпатах'
export const self = 'alex'
export type DemoPerson = { id: string; name: string; role: string; claimed: boolean; departed?: boolean; paidVerb?: 'Оплатив' | 'Оплатила' }
export const people: DemoPerson[] = [
  { id: self, name: 'Богдан', role: 'Організатор', claimed: true, paidVerb: 'Оплатив' },
  { id: 'maya', name: 'Мая', role: 'У кімнаті', claimed: true, paidVerb: 'Оплатила' },
  { id: 'nina', name: 'Оля', role: 'У кімнаті', claimed: true, paidVerb: 'Оплатила' },
  { id: 'dan', name: 'Данило', role: 'У кімнаті', claimed: true, paidVerb: 'Оплатив' },
  { id: 'sofia', name: 'Софія', role: 'Вільний профіль', claimed: false, paidVerb: 'Оплатила' },
]
export const person = (id: string) => people.find((item) => item.id === id)

const ukrainianPlural = new Intl.PluralRules('uk')
export function countLabel(count: number, one: string, few: string, many: string) {
  const plural = ukrainianPlural.select(count)
  return `${count} ${plural === 'one' ? one : plural === 'few' ? few : many}`
}
export function participantCount(count: number, language: 'uk' | 'en' = 'uk') {
  if (language === 'en') return `${count} ${count === 1 ? 'person' : 'people'}`
  return countLabel(count, 'людина', 'людини', 'людей')
}

export function participantLabel(id: string, viewer: string, profile?: DemoPerson, language: 'uk' | 'en' = 'uk') {
  return id === viewer ? (language === 'en' ? 'Me' : 'Я') : profile?.name ?? (language === 'en' ? 'Person' : 'Людина')
}

export type ExpenseDraft = Expense & { readonly description: string }
export type ExpenseValues = Omit<ExpenseDraft, 'allocationPolicy'>

export type DemoExpense = ExpenseDraft & {
  id: string
  round?: number
}

export const expenses: DemoExpense[] = [
  { id: 'market', description: 'Продукти з ринку', allocationPolicy: legacyAllocationPolicy, payerId: 'maya', consumerIds: [self, 'maya', 'nina', 'dan'], amount: 85000 },
  { id: 'lunch', description: 'Обід у колибі', allocationPolicy: legacyAllocationPolicy, payerId: self, consumerIds: [self, 'maya', 'nina', 'dan'], amount: 72000 },
  { id: 'train', description: 'Квитки на потяг', allocationPolicy: legacyAllocationPolicy, payerId: 'dan', consumerIds: [self, 'dan'], amount: 42000 },
  { id: 'cabin', description: 'Будинок на вихідні', allocationPolicy: legacyAllocationPolicy, payerId: 'nina', consumerIds: [self, 'maya', 'nina', 'dan'], amount: 300000, round: 1 },
  { id: 'coffee', description: 'Кава в дорогу', allocationPolicy: legacyAllocationPolicy, payerId: self, consumerIds: ['maya', 'dan'], amount: 18000, round: 1 },
]
export type DemoRoom = {
  name: string; currency?: RoomCurrency; viewer: string; roster: DemoPerson[]; expenses: DemoExpense[]
}
export const fixtureRoom: DemoRoom = { name: roomName, viewer: self, roster: people, expenses }

const examplePeople: DemoPerson[] = [
  ...people,
  { id: 'marko', name: 'Марко', role: 'У кімнаті', claimed: true, paidVerb: 'Оплатив' },
  { id: 'ira', name: 'Іра', role: 'У кімнаті', claimed: true, paidVerb: 'Оплатила' },
  { id: 'lesia', name: 'Леся', role: 'У кімнаті', claimed: true, paidVerb: 'Оплатила' },
  { id: 'taras', name: 'Тарас', role: 'У кімнаті', claimed: true, paidVerb: 'Оплатив' },
  { id: 'nazar', name: 'Назар', role: 'У кімнаті', claimed: true, paidVerb: 'Оплатив' },
]

export const settlementExamplesRoom: DemoRoom = {
  ...fixtureRoom,
  name: 'Приклади розрахунків',
  roster: examplePeople,
  expenses: [
    { id: 'group-shopping', description: 'Продукти для компанії', allocationPolicy: legacyAllocationPolicy, payerId: 'maya', consumerIds: examplePeople.map(({ id }) => id), amount: 250000 },
    ...expenses.filter(({ round }) => round !== undefined),
    { id: 'pizza', description: 'Піца', allocationPolicy: legacyAllocationPolicy, payerId: 'marko', consumerIds: [self, 'marko'], amount: 49000, round: 2 },
    { id: 'juice', description: 'Сік', allocationPolicy: legacyAllocationPolicy, payerId: 'marko', consumerIds: [self, 'marko'], amount: 17900, round: 3 },
    { id: 'museum', description: 'Квитки в музей', allocationPolicy: legacyAllocationPolicy, payerId: 'ira', consumerIds: [self, 'ira'], amount: 40000, round: 2 },
    { id: 'dessert', description: 'Десерт', allocationPolicy: legacyAllocationPolicy, payerId: self, consumerIds: [self, 'lesia'], amount: 13303, round: 3 },
    { id: 'taxi', description: 'Таксі', allocationPolicy: legacyAllocationPolicy, payerId: 'taras', consumerIds: [self, 'taras'], amount: 42000, round: 2 },
    { id: 'breakfast', description: 'Сніданок', allocationPolicy: legacyAllocationPolicy, payerId: self, consumerIds: [self, 'taras'], amount: 16900, round: 3 },
    { id: 'parking', description: 'Паркування', allocationPolicy: legacyAllocationPolicy, payerId: 'nazar', consumerIds: [self, 'nazar'], amount: 29100, round: 2 },
  ],
}

const demoDescriptionsEn: Record<string, string> = {
  market: 'Groceries from the market',
  lunch: 'Lunch at the lodge',
  train: 'Train tickets',
  cabin: 'Weekend cabin',
  coffee: 'Coffee for the road',
  'group-shopping': 'Groceries for the group',
  pizza: 'Pizza',
  juice: 'Juice',
  museum: 'Museum tickets',
  dessert: 'Dessert',
  taxi: 'Taxi',
  breakfast: 'Breakfast',
  parking: 'Parking',
}

export function demoExpenseInEnglish(expense: DemoExpense, fixture: DemoRoom) {
  const original = fixture.expenses.find(({ id }) => id === expense.id)
  const description = demoDescriptionsEn[expense.id]
  // Keep edits and user-created descriptions exactly as entered.
  return description && original?.description === expense.description ? { ...expense, description } : expense
}

export function roomFinance({ roster, expenses }: DemoRoom) {
  const participantIds = roster.map(({ id }) => id)
  const finalized = expenses.filter((expense) => expense.round !== undefined)
  return { finalized, suggestions: bilateralTransfers(participantIds, finalized) }
}
export type RoomFinance = ReturnType<typeof roomFinance>

export function demoCalculationPairs(finance:RoomFinance,roster:DemoPerson[],viewer:string):CalculationPair[] {
  return roster.filter(({id})=>id!==viewer).flatMap(({id,name})=>{
    const contributions=finance.finalized.flatMap((expense)=>expenseObligations(expense)
      .filter(({fromParticipantId,toParticipantId})=>
        (fromParticipantId===viewer && toParticipantId===id)||(fromParticipantId===id && toParticipantId===viewer))
      .map(({fromParticipantId,amount})=>({ id:expense.id, description:expense.description,
        allocationPolicy:expense.allocationPolicy, direction:fromParticipantId===viewer?'outgoing' as const:'incoming' as const, amount })))
    if (!contributions.length) return []
    return [{peer:{id,name},contributions,
      outgoing:finance.suggestions.find((item)=>item.fromParticipantId===viewer&&item.toParticipantId===id)?.amount??0,
      incoming:finance.suggestions.find((item)=>item.toParticipantId===viewer&&item.fromParticipantId===id)?.amount??0}]
  })
}

const whole = new Intl.NumberFormat('uk-UA', { maximumFractionDigits: 0 })
const decimal = new Intl.NumberFormat('uk-UA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
export function formatAmount(minorUnits: number) {
  const number = minorUnits % 100 === 0 ? whole : decimal
  return `${minorUnits < 0 ? '−' : ''}${number.format(Math.abs(minorUnits) / 100)}`
}

export function money(minorUnits: number, currency: RoomCurrency = defaultRoomCurrency) {
  return `${formatAmount(minorUnits)}\u00a0${roomCurrencies[currency].symbol}`
}
