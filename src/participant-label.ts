export function hasDeparted(person: { membershipState?: string }) {
  return person.membershipState === 'left' || person.membershipState === 'kicked'
}

export function participantLabel(id: string, viewer: string, profile: { displayName: string } | undefined, language: 'uk' | 'en') {
  return id === viewer ? (language === 'en' ? 'Me' : 'Я') : profile?.displayName ?? (language === 'en' ? 'Person' : 'Людина')
}
