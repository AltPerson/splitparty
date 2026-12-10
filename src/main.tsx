import { lazy, StrictMode, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { guestSession, queryClient } from './guest-session'
import { RealApp } from './real-app'
import type { LandingProblem, RouteRetry } from './real-app'
import { RecoveryPrompt } from './recovery'
import { NotificationProvider, useNotifications } from './notifications'
import { notificationMessage } from './notification-events'
import type { NotificationEvent } from './notification-events'
import { LanguageFooter, LanguageProvider, useLanguage } from './language'
import './styles.css'
import './expenses-visual.css'

const root = document.getElementById('root')
if (!root) throw new Error('Missing application root')

const DemoApp = lazy(() => import('./App').then(({ App }) => ({ default: App })))
const demoModes = new Set(['home', 'preview', 'walkthrough', 'welcome', 'join', 'participants', 'expenses',
  'debts', 'settlements', 'recovery', 'loading', 'error', 'empty', 'closed', 'receivable', 'examples'])
const locationView = () => ({ pathname: location.pathname, hash: location.hash })

function Routes() {
  const language = useLanguage()
  const [view, setView] = useState(locationView)
  const current = useRef(view)
  const handoff = useRef<(() => void) | undefined>(undefined)
  const [problem, setProblem] = useState<LandingProblem>()
  const { begin, invalidate, scope } = useNotifications()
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
    sync()
    window.scrollTo(0, 0)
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
  const showLandingProblem = (event: 'routeProblem' | 'sourceEnded', message: string, retry?: RouteRetry, retryAt?: number) => {
    const sessionKey = guestSession.options.queryKey
    const startingGuest = queryClient.getQueryData<string | null>(sessionKey)
    const stillSameGuest = guestSession.feedbackScope(startingGuest)
    if (!navigateCurrent('/')) return
    const routeScope = scope()
    // A landing-only check after an uncertain redemption reads the current browser session.
    // Only retries of the original route need to retain and bind its destination.
    const checkRooms = retry === 'check-rooms'
    const ownsSession = retry === 'session'
    const bindsGuest = event === 'sourceEnded' || Boolean(retry && !checkRooms)
    const validContext = () => (!bindsGuest || stillSameGuest()) &&
      (!ownsSession || queryClient.getQueryState(sessionKey)?.status !== 'success')
    const valid = () => routeScope() && validContext()
    const finish = begin(undefined, validContext)
    const text = retry && !checkRooms ? message.replace(/ (?:Спробуй ще раз|Try again)\.$/, '') : message
    handoff.current = () => { finish(event, { message: text }) }
    const landingProblem: LandingProblem = {
      message: text, ownsSession, valid, retryAt,
      ...(checkRooms ? { checkedRooms: () => {
        if (valid()) setProblem((current) => current === landingProblem ? undefined : current)
      } } : retry ? { retry: () => {
        if (!valid() || (retryAt !== undefined && Date.now() < retryAt)) return
        if (ownsSession) void queryClient.resetQueries({ queryKey: sessionKey, exact: true })
        else if (typeof retry === 'function') retry()
        navigate(view.pathname + view.hash, true)
      } } : {}),
    }
    setProblem(landingProblem)
  }
  const reportFailure = (message: string, retry?: RouteRetry, toastOnly?: 'error' | 'info', retryAt?: number) => {
    if (toastOnly) notifyAfterNavigation('/', toastOnly === 'info' ? 'roomUnavailable' : 'routeProblem', undefined, message)
    else showLandingProblem('routeProblem', message, retry, retryAt)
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
    window.addEventListener('popstate', sync)
    window.addEventListener('hashchange', sync)
    return () => {
      window.removeEventListener('popstate', sync)
      window.removeEventListener('hashchange', sync)
    }
  }, [sync])
  if (view.pathname === '/' && demoModes.has(view.hash.slice(1).split('/')[0])) return <Suspense fallback={null}><DemoApp
    onNavigationFailure={(message) => notifyAfterNavigation('/#home', 'routeProblem', undefined, message)} /></Suspense>
  const recovering = view.pathname === '/recover' || view.pathname === '/connect'
  const app = <RealApp pathname={recovering ? '/' : view.pathname} hash={recovering ? '' : view.hash} recovering={recovering}
    onSessionLost={() => showLandingProblem('sourceEnded', notificationMessage('sourceEnded', language), 'check-rooms')} reportFailure={reportFailure}
    landingProblem={problem?.valid() ? problem : undefined}
    navigate={navigate} />
  return <QueryClientProvider client={queryClient}>
    {recovering ? <><div inert>{app}</div><RecoveryPrompt key={view.pathname + view.hash}
      fragment={view.hash} path={view.pathname} onFailure={reportFailure} onSuccess={(purpose, guest) => {
        notifyAfterNavigation('/', purpose === 'connect' ? 'receiverConnected' : 'receiverRecovered', guest)
      }} /></> : app}
  </QueryClientProvider>
}

const initialView = locationView()
const opensLiveApp = initialView.pathname !== '/connect' && initialView.pathname !== '/recover' &&
  !(initialView.pathname === '/' && demoModes.has(initialView.hash.slice(1).split('/')[0]))
if (opensLiveApp) void guestSession.openDocument().catch(() => undefined)

createRoot(root).render(
  <StrictMode>
    <LanguageProvider>
      <NotificationProvider><Routes /></NotificationProvider>
      <LanguageFooter />
    </LanguageProvider>
  </StrictMode>,
)
