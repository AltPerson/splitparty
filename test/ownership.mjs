import { AsyncLocalStorage } from 'node:async_hooks'
import { execFileSync } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import process from 'node:process'

// Both Playwright and focus.mjs launch a dedicated process group on POSIX.
export function killBrowserTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, stdio: 'pipe', timeout: 4000 })
  } else {
    try { process.kill(-child.pid, 'SIGKILL') }
    catch (error) { if (error.code !== 'ESRCH') throw error }
  }
}

// A launch can stall before Playwright or Miniflare returns a handle.
// Observe only the async call that launches it. Never enumerate host processes
// or stop shared esbuild services, other tests' servers or scenario clients.
const launch = new AsyncLocalStorage()
export function trackLaunches() {
  const children = new Map()
  const servers = new Set()
  const spawned = channel('child_process')
  const listening = channel('tracing:net.server.listen:asyncStart')

  function observeChild({ process: child }) {
    if (launch.getStore() !== children) return
    child.once('spawn', () => {
      const browser = child.spawnargs.includes('--remote-debugging-pipe')
      if (!browser && !(/[\\/]workerd(\.exe)?$/.test(child.spawnfile) && child.spawnargs.includes('serve'))) return
      const closed = new Promise(resolve => child.once('close', () => {
        children.delete(child)
        resolve()
      }))
      children.set(child, async () => {
        if (browser) killBrowserTree(child)
        else if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await closed
      })
    })
  }

  function observeServer({ server }) {
    if (launch.getStore() !== children) return
    servers.add(server)
    server.once('close', () => servers.delete(server))
  }

  spawned.subscribe(observeChild)
  listening.subscribe(observeServer)
  return {
    run: task => launch.run(children, task),
    async stopRemaining({ childrenOnly = false } = {}) {
      const stops = [...children.values()].map(stop => stop())
      // A pending Miniflare.dispose() still owns its loopback server during workerd escalation.
      for (const server of childrenOnly ? [] : servers) {
        if (!server.listening) continue
        stops.push(new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve())
          server.closeAllConnections?.()
        }))
      }
      const results = await Promise.allSettled(stops)
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
      if (errors.length) throw new AggregateError(errors, 'Failed to release owned test resources')
    },
    unsubscribe() {
      spawned.unsubscribe(observeChild)
      listening.unsubscribe(observeServer)
    },
  }
}
