const ukrainianPlural = new Intl.PluralRules('uk')

export function participantCount(count: number, language: 'uk' | 'en' = 'uk') {
  if (language === 'en') return `${count} ${count === 1 ? 'person' : 'people'}`
  const plural = ukrainianPlural.select(count)
  return `${count} ${plural === 'one' ? 'людина' : plural === 'few' ? 'людини' : 'людей'}`
}
