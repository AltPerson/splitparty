import type { Profile, RoomParticipant } from './api'

export function hasDeparted(person: RoomParticipant) {
  return person.membershipState === 'left' || person.membershipState === 'kicked'
}

export function participantLabel(id: string, viewer: string, profile: Profile | undefined, language: 'uk' | 'en') {
  return id === viewer ? (language === 'en' ? 'Me' : 'Я') : profile?.displayName ?? (language === 'en' ? 'Person' : 'Людина')
}
