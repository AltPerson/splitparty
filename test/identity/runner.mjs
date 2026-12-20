import assert from 'node:assert/strict'
import { URL } from 'node:url'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import console from 'node:console'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'

// A timeout must fail the run. Only the owner may remove storage, and only
// after the child has stopped. Preserve the first fault if teardown also fails.
export async function withCleanup(run, cleanup) {
  let result
  try {
    result = await run()
  } catch (error) {
    try { await cleanup() }
    catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Identity suite and cleanup failed', { cause: cleanupError })
    }
    throw error
  }
  await cleanup()
  return result
}

export async function phase(name, ms, task, signal) {
  const start = Date.now()
  const end = Promise.withResolvers()
  const interrupt = () => {
    // The enclosing suite can reject first. Keep the nested setup or readiness phase visible.
    console.error('Interrupted during', name)
    end.reject(signal.reason)
  }
  signal?.throwIfAborted()
  signal?.addEventListener('abort', interrupt, { once: true })
  const timer = globalThis.setTimeout(() => end.reject(Error('deadline exceeded')), ms)
  try {
    const result = await Promise.race([task(), end.promise])
    console.log('PASS', name, Date.now() - start, 'ms')
    return result
  } catch (error) {
    throw new Error('Failed ' + name + ' after ' + (Date.now() - start) + 'ms', { cause: error })
  } finally {
    globalThis.clearTimeout(timer)
    signal?.removeEventListener('abort', interrupt)
  }
}

export function wrangler(args, { port, capture = false } = {}) {
  const windows = process.platform === 'win32'
  const serving = port !== undefined
  const child = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], {
    cwd: new URL('../../', import.meta.url),
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    detached: !windows, windowsHide: true,
    stdio: serving ? ['ignore', 'pipe', 'pipe', 'ipc'] : capture ? 'pipe' : 'inherit',
  })
  // Drain inherited pipes so close also waits for the serving process.
  let stdout = ''
  let stderr = ''
  if (capture) {
    child.stdin.end()
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  } else {
    child.stdout?.resume()
    child.stderr?.resume()
  }
  const ready = Promise.withResolvers()
  let startupError
  child.once('error', error => { startupError = error })
  const closed = new Promise(resolve => child.once('close', resolve))
  child.on('message', message => {
    let info
    try { info = JSON.parse(message) } catch { return }
    if (info?.event === 'DEV_SERVER_READY') ready.resolve(info)
  })

  async function wait() {
    if (!serving) {
      const code = await closed
      if (startupError) throw startupError
      if (capture) return { code, stdout, stderr }
      assert.equal(code, 0, 'Wrangler migration failed')
      return
    }
    // A matching ledger on a foreign port is not proof of ownership.
    const info = await Promise.race([ready.promise, closed.then(code => {
      const reason = child.signalCode ?? 'exit ' + code
      throw startupError ?? Error('Worker exited before binding port ' + port + ' (' + reason + ')')
    })])
    assert.equal(info.ip, '127.0.0.1')
    assert.equal(info.port, port, 'Worker bound an unexpected port')
    if (windows) {
      // Two workerd processes can both announce the same TCP port on Windows.
      // Check the listener table before sending any requests. Do not depend on localized state names.
      const { stdout } = await promisify(execFile)('netstat.exe', ['-ano', '-p', 'tcp'], { windowsHide: true, timeout: 5000 })
      const listeners = stdout.split('\n').filter(line => {
        const [, local, remote] = line.trim().split(/\s+/)
        return (local === '127.0.0.1:' + port || local === '0.0.0.0:' + port) && remote === '0.0.0.0:0'
      })
      assert.equal(listeners.length, 1, 'Expected one exclusive Worker listener on port ' + port)
    }
  }

  async function stop() {
    if (!child.pid) return
    if (windows) {
      if (child.exitCode === null && child.signalCode === null) {
        const killed = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 })
        assert.equal(killed.status, 0, 'Could not stop identity Worker tree')
      }
    } else {
      try {
        process.kill(-child.pid, 'SIGTERM')
        if (await Promise.race([closed.then(() => false), delay(2000, true, { ref: false })])) {
          process.kill(-child.pid, 'SIGKILL')
        }
      } catch (error) {
        if (error.code !== 'ESRCH') throw error
      }
    }
    await closed
  }
  function assertRunning() {
    assert.ok(child.pid && child.exitCode === null && child.signalCode === null, 'Owned identity Worker exited')
  }
  return { wait, stop, assertRunning }
}
