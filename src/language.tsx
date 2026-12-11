import { createContext, useContext, useLayoutEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { apiMessage, roomCreationBudgetMessage } from './api'
import type { ApiMessageLanguage } from './api'

type Language = ApiMessageLanguage
const previewEnabled = import.meta.env.VITE_LANGUAGE_PREVIEW === '1'
const languageKey = 'splitparty-language'
const LanguageContext = createContext<{ language: Language; choose: (language: Language) => void }>({
  language: 'uk', choose: () => undefined,
})

function initialLanguage(): Language {
  if (!previewEnabled) return 'uk'
  try {
    const saved = localStorage.getItem(languageKey)
    if (saved === 'en' || saved === 'uk') return saved
  } catch { /* The browser can disable preference storage. */ }
  for (const locale of navigator.languages) {
    const language = locale.toLowerCase().split('-')[0]
    if (language === 'uk' || language === 'en') return language
  }
  return 'uk'
}

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setLanguage] = useState(initialLanguage)
  useLayoutEffect(() => {
    if (!previewEnabled) return
    document.documentElement.lang = language
    document.title = language === 'en' ? 'SplitParty — shared expenses with friends' : 'SplitParty — спільні витрати з друзями'
  }, [language])

  function choose(next: Language) {
    setLanguage(next)
    try { localStorage.setItem(languageKey, next) }
    catch { /* Keep the selection for this tab when storage is unavailable. */ }
  }

  return <LanguageContext.Provider value={{ language, choose }}>{children}</LanguageContext.Provider>
}

export function useCopy() {
  const language = useLanguage()
  return <T extends string>(uk: T, en: T) => language === 'en' ? en : uk
}

export function useLanguage() {
  return useContext(LanguageContext).language
}

export function useApiCopy() {
  const { language } = useContext(LanguageContext)
  return useMemo(() => ({
    apiMessage: (error: unknown) => apiMessage(error, language),
    roomCreationBudgetMessage: (resetAt?: number) => roomCreationBudgetMessage(resetAt, language),
  }), [language])
}

export function LanguageFooter({ children }: { children: ReactNode }) {
  const { language, choose } = useContext(LanguageContext)
  return <footer className="language-footer">
    <div className="footer-controls">
      {previewEnabled && <div className="language-options" role="group" aria-label={language === 'en' ? 'Language' : 'Мова'}>
        <button type="button" lang="uk" aria-label="Українська" aria-pressed={language === 'uk'} onClick={() => choose('uk')}>УКР</button>
        <button type="button" lang="en" aria-label="English" aria-pressed={language === 'en'} onClick={() => choose('en')}>EN</button>
      </div>}
      <div className="footer-utilities" role="group" aria-label={language === 'en' ? 'Help and policies' : 'Довідка й правила'}>
        {children}
      </div>
    </div>
  </footer>
}
