import { lazy, StrictMode, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { guestSession, queryClient } from './guest-session'
import { RealApp } from './real-app'
import { routeMessage } from './route-failure'
import type { LandingProblem, RouteProblem } from './route-failure'
import { RecoveryPrompt } from './RecoveryPrompt'
import { NotificationProvider, useNotifications } from './notifications'
import { notificationMessage } from './notification-events'
import type { NotificationEvent } from './notification-events'
import { FooterLanguage, LanguageProvider, useCopy, useLanguage } from './language'
import { Icon } from './ui'
import './styles.css'
import './expenses-visual.css'

const root = document.getElementById('root')
if (!root) throw new Error('Missing application root')

const DemoApp = lazy(() => import('./App').then(({ App }) => ({ default: App })))
const PrivacyNotice = lazy(() => import('./privacy').then(({ PrivacyNotice }) => ({ default: PrivacyNotice })))
const TermsNotice = lazy(() => import('./terms').then(({ TermsNotice }) => ({ default: TermsNotice })))
const GuideNotice = lazy(() => import('./guide').then(({ GuideNotice }) => ({ default: GuideNotice })))
const footerNotices = { guide: GuideNotice, privacy: PrivacyNotice, terms: TermsNotice }
const demoModes = new Set(['home', 'preview', 'walkthrough', 'welcome', 'join', 'participants', 'expenses',
  'debts', 'settlements', 'recovery', 'loading', 'error', 'empty', 'closed', 'receivable', 'examples'])
const locationView = () => ({ pathname: location.pathname, hash: location.hash })
type FooterNotice = keyof typeof footerNotices

function isFooterNotice(notice: unknown): notice is FooterNotice {
  return notice === 'guide' || notice === 'privacy' || notice === 'terms'
}

function directNotice({ pathname, hash }: ReturnType<typeof locationView>): FooterNotice | null {
  const notice = hash.slice(1)
  return pathname === '/' && isFooterNotice(notice) ? notice : null
}

function noticeFromHistory(): FooterNotice | null {
  const notice = history.state?.legalNotice
  if (isFooterNotice(notice)) return notice
  // Keep existing Privacy history entries usable after an upgrade.
  return history.state?.privacyNotice === true ? 'privacy' : null
}

function followLink(event: MouseEvent<HTMLAnchorElement>, action: () => void) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  action()
}

function Routes() {
  const language = useLanguage()
  const copy = useCopy()
  const [view, setView] = useState(locationView)
  const [contextualNotice, setContextualNotice] = useState(noticeFromHistory)
  const direct = directNotice(view)
  const activeNotice = direct ?? contextualNotice
  const noticeOpeners = useRef<Partial<Record<FooterNotice, HTMLElement | null>>>({})
  const previousNotice = useRef<FooterNotice | null>(null)
  const noticeDismissal = useRef<{ next?: FooterNotice } | null>(null)
  const current = useRef(view)
  const handoff = useRef<(() => void) | undefined>(undefined)
  const [problem, setProblem] = useState<LandingProblem>()
  const { begin, invalidate, scope } = useNotifications()
  const showNotice = useCallback((legalNotice: FooterNotice) => {
    history.pushState({ legalNotice }, '')
    setContextualNotice(legalNotice)
  }, [])
  const sync = useCallback(() => {
    invalidate()
    handoff.current = undefined
    setProblem(undefined)
    current.current = locationView()
    setView(current.current)
  }, [invalidate])
  const navigate = useCallback((path: string, replace?: boolean) => {
    if (replace) history.replaceState(null, '', path)
    else history.pushState(null, '', path)
    setContextualNotice(null)
    sync()
    window.scrollTo(0, 0)
    document.querySelector('.room-landing')?.scrollTo(0, 0)
  }, [sync])
  const navigateCurrent = (destination: string) => {
    if (current.current !== view || location.pathname !== view.pathname || location.hash !== view.hash) return false
    navigate(destination, true)
    return true
  }
  const notifyAfterNavigation = (destination: string, event: NotificationEvent, guest?: string | null, message?: string) => {
    if (!navigateCurrent(destination)) return
    const finish = begin(guest)
    handoff.current = () => { finish(event, message ? { message } : undefined) }
  }
  const reportFailure = (failure: RouteProblem, event: 'routeProblem' | 'sourceEnded' = 'routeProblem') => {
    const { recovery, retryAt, presentation } = failure
    const message = routeMessage(failure, language)
    if (presentation) {
      notifyAfterNavigation('/', presentation === 'info-toast' ? 'roomUnavailable' : 'routeProblem', undefined, message)
      return
    }

    const sessionKey = guestSession.options.queryKey
    const startingGuest = queryClient.getQueryData<string | null>(sessionKey)
    const stillSameGuest = guestSession.feedbackScope(startingGuest)
    if (!navigateCurrent('/')) return
    const routeScope = scope()
    // A landing-only check after an uncertain redemption reads the current browser session.
    // Only retries of the original route need to retain and bind its destination.
    const checkRooms = recovery === 'check-rooms'
    const ownsSession = recovery === 'session'
    const canRetry = ownsSession || recovery === 'route' || typeof recovery === 'function'
    const bindsGuest = event === 'sourceEnded' || canRetry
    const validContext = () => (!bindsGuest || stillSameGuest()) &&
      (!ownsSession || queryClient.getQueryState(sessionKey)?.status !== 'success')
    const valid = () => routeScope() && validContext()
    const finish = begin(undefined, validContext)
    handoff.current = () => { finish(event, { message }) }
    const landingProblem: LandingProblem = {
      message, ownsSession, valid, retryAt,
    }
    if (checkRooms) {
      landingProblem.checkedRooms = () => {
        if (valid()) setProblem((current) => current === landingProblem ? undefined : current)
      }
    } else if (canRetry) {
      landingProblem.retry = () => {
        if (!valid() || (retryAt !== undefined && Date.now() < retryAt)) return
        if (ownsSession) void queryClient.resetQueries({ queryKey: sessionKey, exact: true })
        else if (typeof recovery === 'function') recovery()
        navigate(view.pathname + view.hash, true)
      }
    }
    setProblem(landingProblem)
  }
  useLayoutEffect(() => {
    const publish = handoff.current
    handoff.current = undefined
    publish?.()
  }, [view])
  useLayoutEffect(() => {
    if (!problem) return
    const removeObsolete = () => {
      if (!problem.valid()) setProblem((current) => current === problem ? undefined : current)
    }
    removeObsolete()
    return queryClient.getQueryCache().subscribe(({ query }) => {
      if (query.queryKey[0] === guestSession.options.queryKey[0]) removeObsolete()
    })
  }, [problem])
  useEffect(() => {
    const syncHistory = () => {
      const next = noticeDismissal.current?.next
      noticeDismissal.current = null
      const changedView = location.pathname !== current.current.pathname || location.hash !== current.current.hash
      if (next && !changedView) showNotice(next)
      else setContextualNotice(noticeFromHistory())
      if (changedView) sync()
    }
    window.addEventListener('popstate', syncHistory)
    window.addEventListener('hashchange', syncHistory)
    return () => {
      window.removeEventListener('popstate', syncHistory)
      window.removeEventListener('hashchange', syncHistory)
    }
  }, [showNotice, sync])
  useLayoutEffect(() => {
    const closed = previousNotice.current
    previousNotice.current = activeNotice
    if (closed && !activeNotice) noticeOpeners.current[closed]?.focus({ preventScroll: true })
  }, [activeNotice])
  const Notice = activeNotice && footerNotices[activeNotice]
  const notice = Notice && <Suspense fallback={null}>
    <Notice onClose={() => {
      if (direct) navigate('/', true)
      else {
        noticeDismissal.current = {}
        setContextualNotice(null)
        history.back()
      }
    }} />
  </Suspense>
  if (direct) return notice
  const openNotice = (legalNotice: FooterNotice) => {
    // Do not let the outgoing notice's pending history traversal consume the next tap.
    if (noticeDismissal.current) noticeDismissal.current.next = legalNotice
    else showNotice(legalNotice)
  }
  const footerItems = [
    ['guide', 'help', copy('Як користуватися', 'How to use')],
    ['privacy', 'shield', copy('Конфіденційність', 'Privacy')],
    ['terms', 'document', copy('Умови використання', 'Terms of Use')],
  ] as const
  const footer = <footer className="language-footer">
    <div className="footer-utilities" role="group" aria-label={copy('Інструменти футера', 'Footer controls')}>
      {footerItems.map(([id, icon, label]) => {
        const control = {
          className: 'footer-link',
          'aria-label': label,
          'aria-haspopup': 'dialog' as const,
          title: label,
          ref: (element: HTMLElement | null) => { noticeOpeners.current[id] = element },
          children: <Icon name={icon} size={19} />,
        }
        return id === 'guide'
          ? <a key={id} {...control} href="/#guide" onClick={event => followLink(event, () => openNotice(id))} />
          : <button key={id} {...control} type="button" onClick={() => openNotice(id)} />
      })}
      <FooterLanguage><Icon name="globe" size={19} /></FooterLanguage>
    </div>
  </footer>
  if (view.pathname === '/' && demoModes.has(view.hash.slice(1).split('/')[0])) return <>
    <Suspense fallback={null}><DemoApp
      onNavigationFailure={(message) => notifyAfterNavigation('/#home', 'routeProblem', undefined, message)} /></Suspense>
    {footer}
    {notice}
  </>
  const recovering = view.pathname === '/recover' || view.pathname === '/connect'
  const app = <RealApp pathname={recovering ? '/' : view.pathname} hash={recovering ? '' : view.hash} recovering={recovering}
    onSessionLost={() => reportFailure({
      reason: notificationMessage('sourceEnded', language), recovery: 'check-rooms',
    }, 'sourceEnded')}
    reportFailure={reportFailure}
    landingProblem={problem?.valid() ? problem : undefined}
    navigate={navigate} />
  return <><QueryClientProvider client={queryClient}>
    {recovering ? <><div inert>{app}</div><RecoveryPrompt key={view.pathname + view.hash}
      fragment={view.hash} path={view.pathname} onFailure={reportFailure} onSuccess={(purpose, guest) => {
        notifyAfterNavigation('/', purpose === 'connect' ? 'receiverConnected' : 'receiverRecovered', guest)
      }} /></> : app}
  </QueryClientProvider>{footer}{notice}</>
}

const initialView = locationView()
const opensLiveApp = !directNotice(initialView) && initialView.pathname !== '/connect' && initialView.pathname !== '/recover' &&
  !(initialView.pathname === '/' && demoModes.has(initialView.hash.slice(1).split('/')[0]))
if (opensLiveApp) void guestSession.openDocument().catch(() => undefined)

createRoot(root).render(
  <StrictMode>
    <LanguageProvider>
      <NotificationProvider><Routes /></NotificationProvider>
    </LanguageProvider>
  </StrictMode>,
)
