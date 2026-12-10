export const financialProtocolHeader = 'X-SplitParty-Finance'
export const financialProtocol = 'expense-allocation-v4'

export function calculationCacheKey(participantId: string, revision: number, rosterVersion: number) {
  return `${participantId}.${revision}.${rosterVersion}`
}

export function isFinancialPath(path: string) {
  return /^\/api\/rooms\/[^/]+\/(?:expenses|settlements|calculations)(?=[/?]|$)/.test(path)
}
