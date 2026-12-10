export type AccessPurpose = 'connect' | 'transfer'
export const accessStates = ['pending', 'consumed', 'revoked', 'replaced', 'expired'] as const
export type AccessState = typeof accessStates[number]
export type AccessReceiver =
  | { kind: 'anonymous' }
  | { kind: 'same-profile' | 'other-profile'; proof: string }

export const accessPath = (purpose: AccessPurpose) => purpose === 'connect' ? '/connect' : '/recover'

export function isAccessPurpose(value: unknown): value is AccessPurpose {
  return value === 'connect' || value === 'transfer'
}

export function isAccessReceiver(value: unknown): value is AccessReceiver {
  if (typeof value !== 'object' || value === null || !('kind' in value)) return false
  if (value.kind === 'anonymous') return Object.keys(value).length === 1
  return (value.kind === 'same-profile' || value.kind === 'other-profile') && Object.keys(value).length === 2
    && 'proof' in value && typeof value.proof === 'string' && /^[0-9a-f]{64}$/.test(value.proof)
}
