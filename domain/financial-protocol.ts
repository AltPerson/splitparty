export const financialProtocolHeader = 'X-SplitParty-Finance'
export const financialProtocol = 'expense-allocation-v4'

// Pre-key Workers reject this version before writing, even if they ignore the key.
export const expenseCreateProtocol = 'expense-create-v5'

export function calculationCacheKey(participantId: string, revision: number, rosterVersion: number) {
  return `${participantId}.${revision}.${rosterVersion}`
}

export function isFinancialPath(path: string) {
  return /^\/api\/rooms\/[^/]+\/(?:expenses|settlements|calculations)(?=[/?]|$)/.test(path)
}
