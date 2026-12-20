export type ParticipantView = { id: string; name: string; role: string; claimed: boolean; departed?: boolean }

export function participantLabel(id: string, viewer: string, profile?: ParticipantView, language: 'uk' | 'en' = 'uk') {
  return id === viewer ? (language === 'en' ? 'Me' : 'Я') : profile?.name ?? (language === 'en' ? 'Person' : 'Людина')
}
