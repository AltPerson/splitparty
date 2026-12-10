export const profileInvitationPrefix = 'profile-'
export const invitationPageSize = 50

export type InvitationPage = {
  group: 'claimed' | 'unclaimed'
  offset: number
  participantCount: number
  claimedCount: number
  rosterVersion?: number
}
