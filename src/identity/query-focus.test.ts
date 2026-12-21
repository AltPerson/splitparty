import { afterEach, describe, expect, it, vi } from 'vitest'
import { focusManager, QueryClient, QueryObserver } from '@tanstack/react-query'
import { listenForQueryFocus } from './query-focus'

class Page extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible'
}

afterEach(() => {
  focusManager.setEventListener(() => undefined)
  focusManager.setFocused(undefined)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('native query focus', () => {
  it('coalesces one activation and still reports repeated visible-window focus', async () => {
    vi.useFakeTimers()
    const page = new Page()
    const browser = new EventTarget()
    const notify = vi.fn()
    const stop = listenForQueryFocus(notify, page, browser)
    browser.dispatchEvent(new Event('focus'))
    page.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(notify).toHaveBeenCalledTimes(1)
    browser.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(0)
    expect(notify).toHaveBeenCalledTimes(2)
    page.visibilityState = 'hidden'
    page.dispatchEvent(new Event('visibilitychange'))
    expect(notify).toHaveBeenCalledTimes(3)
    page.visibilityState = 'visible'
    page.dispatchEvent(new Event('visibilitychange'))
    stop()
    await vi.advanceTimersByTimeAsync(0)
    browser.dispatchEvent(new Event('focus'))
    expect(notify).toHaveBeenCalledTimes(3)
  })

  it('keeps targeted query opt-ins and dynamic suppression effective', async () => {
    vi.useFakeTimers()
    const page = new Page()
    const browser = new EventTarget()
    vi.stubGlobal('document', page)
    focusManager.setFocused(undefined)
    focusManager.setEventListener(notify => listenForQueryFocus(notify, page, browser))
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
    cache.mount()
    let suppress = false
    const opted = vi.fn(async () => 1)
    const excluded = vi.fn(async () => 1)
    const guarded = vi.fn(async () => 1)
    const stops = [
      new QueryObserver(cache, { queryKey: ['availability'], queryFn: opted, refetchOnWindowFocus: true }),
      new QueryObserver(cache, { queryKey: ['other'], queryFn: excluded }),
      new QueryObserver(cache, { queryKey: ['room'], queryFn: guarded, refetchOnWindowFocus: () => !suppress }),
    ].map(observer => observer.subscribe(() => {}))
    await vi.advanceTimersByTimeAsync(0)
    expect([opted.mock.calls.length, excluded.mock.calls.length, guarded.mock.calls.length]).toEqual([1, 1, 1])
    suppress = true
    browser.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(0)
    expect([opted.mock.calls.length, excluded.mock.calls.length, guarded.mock.calls.length]).toEqual([2, 1, 1])
    suppress = false
    browser.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(0)
    expect([opted.mock.calls.length, excluded.mock.calls.length, guarded.mock.calls.length]).toEqual([3, 1, 2])
    stops.forEach(stop => stop())
    cache.unmount()
    cache.clear()
  })
})
