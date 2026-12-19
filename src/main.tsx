import { lazy, StrictMode, Suspense, useCallback, useMemo, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { MouseEvent } from 'react'
import { BrowserRouter, useLocation, useNavigate, useNavigationType } from 'react-router'
import { QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { guestSession, queryClient } from './guest-session'
import { LiveRoutes, privatePaths } from './live-routes'
import { routeMessage } from './route-failure'
import type { LandingProblem, RouteProblem } from './route-failure'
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
type View = Pick<Location, 'pathname' | 'hash'>
type FooterNotice = keyof typeof footerNotices

function isFooterNotice(notice: unknown): notice is FooterNotice {
  return notice === 'guide' || notice === 'privacy' || notice === 'terms'
}

// Match raw paths before any router decoding, both at bootstrap and during navigation.
function destination({ pathname, hash }: View) {
  if (privatePaths.some(path => path === pathname)) return { kind: 'recovery' } as const
  if (pathname === '/') {
    const fragment = hash.slice(1)
    if (isFooterNotice(fragment)) return { kind: 'notice', notice: fragment } as const
    if (demoModes.has(fragment.split('/')[0])) return { kind: 'demo' } as const
  }
  return { kind: 'live' } as const
}

function contextualNotice(state: unknown): FooterNotice | null {
  if (!state || typeof state !== 'object') return null
  if ('legalNotice' in state && isFooterNotice(state.legalNotice)) return state.legalNotice
  return 'privacyNotice' in state && state.privacyNotice === true ? 'privacy' : null
}

// Two pre-router entries can share a URL and have no location key. Observe only
// their notice value. BrowserRouter still owns all navigation and history writes.
function subscribeLegacyNotice(refresh: () => void) {
  window.addEventListener('popstate', refresh)
  return () => window.removeEventListener('popstate', refresh)
}

function readLegacyNotice() {
  return contextualNotice(history.state)
}

function followLink(event: MouseEvent<HTMLAnchorElement>, action: () => void) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  action()
}

function Application() {
  const navigation = useNavigationType()
  const language = useLanguage()
  const copy = useCopy()
  const entry = useLocation()
  const go = useNavigate()
  const { pathname, hash } = entry
  const view = useMemo(() => ({ pathname, hash }), [pathname, hash])
  const target = destination(view)
  const direct = target.kind === 'notice'
  const legacyNotice = useSyncExternalStore(subscribeLegacyNotice, readLegacyNotice)
  const activeNotice = direct ? target.notice : contextualNotice(entry.state) ?? legacyNotice
  const noticeOpeners = useRef<Partial<Record<FooterNotice, HTMLElement | null>>>({})
  const previousNotice = useRef<FooterNotice | null>(null)
  const noticeDismissal = useRef<{ next?: FooterNotice } | null>(null)
  const current = useRef<View | null>(view)
  const handoff = useRef<(() => void) | undefined>(undefined)
  const [problem, setProblem] = useState<LandingProblem>()
  const { begin, invalidate, scope } = useNotifications()
  const showNotice = useCallback((legalNotice: FooterNotice) => {
    void go({ pathname, search: entry.search, hash }, { state: { legalNotice } })
  }, [go, pathname, entry.search, hash])
  const resetFeedback = useCallback(() => {
    invalidate()
    handoff.current = undefined
    setProblem(undefined)
  }, [invalidate])
  const replaceRoute = (path: string) => {
    void go(path, { replace: true })
    // Bind new feedback immediately, before the next render or another async completion.
    current.current = null
    resetFeedback()
  }
  const navigateCurrent = (destination: string) => {
    if (current.current !== view || location.pathname !== view.pathname || location.hash !== view.hash) return false
    replaceRoute(destination)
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
        replaceRoute(view.pathname + view.hash)
      }
    }
    setProblem(landingProblem)
  }
  useLayoutEffect(() => {
    const next = noticeDismissal.current?.next
    noticeDismissal.current = null
    if (current.current === view) {
      if (next) showNotice(next)
      return
    }
    // Back, Forward and native fragment links have no programmatic handoff.
    if (current.current) resetFeedback()
    if (navigation !== 'POP' && target.kind !== 'demo') {
      window.scrollTo(0, 0)
      document.querySelector('.room-landing')?.scrollTo(0, 0)
    }
    current.current = view
    const publish = handoff.current
    handoff.current = undefined
    publish?.()
  }, [entry, activeNotice, view, showNotice, resetFeedback, navigation, target.kind])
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
  useLayoutEffect(() => {
    const closed = previousNotice.current
    previousNotice.current = activeNotice
    if (closed && !activeNotice) noticeOpeners.current[closed]?.focus({ preventScroll: true })
  }, [activeNotice])
  const Notice = activeNotice && footerNotices[activeNotice]
  const notice = Notice && <Suspense fallback={null}>
    <Notice onClose={() => {
      if (direct) replaceRoute('/')
      else if (history.length === 1) {
        // A restored notice may have no previous history entry.
        void go({ pathname, search: entry.search, hash }, { replace: true })
      } else {
        noticeDismissal.current = {}
        void go(-1)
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
  if (target.kind === 'demo') return <>
    <Suspense fallback={null}><DemoApp
      onNavigationFailure={(message) => notifyAfterNavigation('/#home', 'routeProblem', undefined, message)} /></Suspense>
    {footer}
    {notice}
  </>
  return <><QueryClientProvider client={queryClient}>
    {/* Private entry discards the previous guest's dialogs, even if preview returns to the same guest. */}
    <LiveRoutes key={target.kind} recovering={target.kind === 'recovery'} reportFailure={reportFailure}
      landingProblem={problem?.valid() ? problem : undefined}
      onSessionLost={() => reportFailure({
        reason: notificationMessage('sourceEnded', language), recovery: 'check-rooms',
      }, 'sourceEnded')}
      onRecovered={(purpose, guest) => {
        notifyAfterNavigation('/', purpose === 'connect' ? 'receiverConnected' : 'receiverRecovered', guest)
      }} />
  </QueryClientProvider>{footer}{notice}</>
}

if (destination(location).kind === 'live') void guestSession.openDocument().catch(() => undefined)

createRoot(root).render(
  <StrictMode>
    <LanguageProvider>
      <NotificationProvider>
        <BrowserRouter useTransitions={false}><Application /></BrowserRouter>
      </NotificationProvider>
    </LanguageProvider>
  </StrictMode>,
)
