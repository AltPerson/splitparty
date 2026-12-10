import { expect, it } from 'vitest'
import { demoCalculationPairs, fixtureRoom, roomFinance, self } from './demo'

it('derives cumulative pair totals and purchase explanations from finalized expenses only', () => {
  const pairs = demoCalculationPairs(roomFinance(fixtureRoom),fixtureRoom.roster,self)
  expect(pairs.find(({peer})=>peer.id==='nina')).toMatchObject({outgoing:75000,incoming:0})
  expect(pairs.flatMap(({contributions})=>contributions).every(({id})=>id==='cabin'||id==='coffee')).toBe(true)
})
