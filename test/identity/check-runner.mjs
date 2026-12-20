// Local negative cases use real Wrangler children with isolated persistence.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import process from 'node:process'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { phase, withCleanup, wrangler } from './runner.mjs'

test('a cancelled direct build cannot allocate Miniflare or recreate storage', async () => {
  const { createDirectRuntime } = await import('./direct-runtime.mjs')
  const stop = new globalThis.AbortController()
  const storage = await mkdtemp(join(tmpdir(), 'splitparty-cancel-'))
  const pending = createDirectRuntime(storage, stop.signal)
  stop.abort()
  try {
    await assert.rejects(pending, error => error === stop.signal.reason)
    assert.deepEqual(await readdir(storage), [])
  } finally {
    await rm(storage, { recursive: true, force: true })
  }
})

test('retains the execution fault when teardown also fails', async () => {
  const original = Error('original')
  const cleanup = Error('cleanup')
  await assert.rejects(withCleanup(async () => { throw original }, async () => { throw cleanup }), error => {
    assert.deepEqual(error.errors, [original, cleanup])
    return true
  })
})

test('timeout and interruption identify the phase and always run teardown', async () => {
  for (const abort of [false, true]) {
    const controller = new globalThis.AbortController()
    let stops = 0
    const pending = withCleanup(() => phase('readiness', abort ? 5000 : 1,
      () => new Promise(() => {}), controller.signal), async () => { stops++ })
    if (abort) controller.abort(Error('interrupted'))
    await assert.rejects(pending, error => {
      assert.match(error.message, /readiness/)
      assert.equal(error.cause.message, abort ? 'interrupted' : 'deadline exceeded')
      return true
    })
    assert.equal(stops, 1)
  }
})

async function withWorker(port, run) {
  const state = await mkdtemp(join(tmpdir(), 'splitparty-check-owner-'))
  const worker = wrangler(['dev', '--config', 'test/identity/wrangler.jsonc', '--local',
    '--persist-to', state, '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0'], { port })
  return withCleanup(async () => {
    await phase('readiness', 90_000, worker.wait)
    worker.assertRunning()
    await run()
  }, async () => {
    await phase('stop', 10_000, worker.stop)
    // Windows can briefly retain SQLite handles after the Wrangler tree exits.
    await rm(state, { recursive: true, force: true, maxRetries: 5 })
  })
}

async function expectOccupied(port) {
  await assert.rejects(withWorker(port, () => assert.fail('Second Worker took a foreign port')), error => {
    assert.match(error.cause?.message ?? '', /exited before binding|unexpected port|Expected one exclusive Worker listener/)
    return true
  })
}

test('a foreign listener receives no requests and a second runner cannot replace the first', async () => {
  let requests = 0
  const foreign = createServer((_, response) => { requests++; response.end('[]') })
  await new Promise((resolve, reject) => {
    foreign.once('error', reject)
    foreign.listen(0, '127.0.0.1', resolve)
  })
  const { port } = foreign.address()
  try {
    await expectOccupied(port)
    assert.equal(requests, 0)
  } finally {
    await new Promise(resolve => foreign.close(resolve))
  }
  await withWorker(port, async () => {
    await expectOccupied(port)
    const health = await globalThis.fetch('http://127.0.0.1:' + port + '/api/health')
    assert.equal(health.status, 200)
    await health.arrayBuffer()
  })
})

async function interruptRunner(storage, preload, ...args) {
  const runner = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
    'test/identity/run.mjs', ...args], {
    timeout: 45_000, killSignal: 'SIGKILL', detached: process.platform !== 'win32',
    env: { ...process.env, TMP: storage, TEMP: storage, TMPDIR: storage }, windowsHide: true,
  })
  let log = ''
  runner.stdout.on('data', chunk => { log += chunk })
  runner.stderr.on('data', chunk => { log += chunk })
  const code = await new Promise((resolve, reject) => {
    runner.once('error', reject)
    runner.once('close', resolve)
  })
  if (process.platform !== 'win32') {
    // The OS can still be reaping esbuild after the runner exits. A stopped
    // workerd, however, must not survive a failed test or the parent watchdog.
    const deadline = Date.now() + 2000
    try {
      while (Date.now() < deadline) {
        process.kill(-runner.pid, 0)
        await delay(25)
      }
      process.kill(-runner.pid, 'SIGKILL')
      assert.fail('Identity runner left a process group behind')
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  assert.equal(code, 1, log)
  return log
}

for (const point of ['first SQLite', 'readiness', 'setup migrations apply']) {
  test('direct SIGTERM after ' + point + ' disposes Miniflare before removing D1', async () => {
    const storage = await mkdtemp(join(tmpdir(), 'splitparty-direct-'))
    const args = point === 'setup migrations apply' ? ['--calculator-only'] : []
    // Windows cannot deliver a catchable SIGTERM. Exercise the same listeners in the child.
    const preload = `
      import { createRequire } from 'node:module'
      import { readdirSync } from 'node:fs'
      import { tmpdir } from 'node:os'
      const sqlite = () => readdirSync(tmpdir(), { recursive: true }).filter(p => p.endsWith('.sqlite')).length
      const { Miniflare } = createRequire(process.cwd() + '/package.json')('miniflare')
      const dispose = Miniflare.prototype.dispose
      Miniflare.prototype.dispose = async function () {
        await dispose.call(this)
        console.log('disposed before removing SQLite', sqlite())
      }
      process.once('SIGTERM', () => console.log('foreign listener preserved'))
      function interrupt() {
        console.log('interrupt with SQLite', sqlite())
        if (process.platform === 'win32') process.emit('SIGTERM')
        else process.kill(process.pid, 'SIGTERM')
      }
      if ('${point}' === 'first SQLite') {
        const scan = setInterval(() => {
          if (!sqlite()) return
          clearInterval(scan)
          interrupt()
        }, 5)
        scan.unref()
      } else {
        const log = console.log
        console.log = (...args) => {
          log(...args)
          if (args.join(' ').startsWith('PASS ${point}')) {
            console.log = log
            interrupt()
          }
        }
      }
    `
    try {
      const log = await interruptRunner(storage, preload, '--direct', ...args)
      assert.match(log, /interrupt with SQLite [1-9]/)
      assert.match(log, /foreign listener preserved/)
      assert.match(log, /Interrupted by SIGTERM/)
      assert.match(log, /disposed before removing SQLite [1-9]/)
      assert.match(log, /PASS identity teardown/)
      assert.deepEqual(await readdir(storage), [])
    } finally {
      await rm(storage, { recursive: true, force: true, maxRetries: 5 })
    }
  })
}

for (const name of ['SIGTERM', 'SIGINT']) {
  test(name + ' during direct teardown fails after cleanup', async () => {
    const storage = await mkdtemp(join(tmpdir(), 'splitparty-teardown-'))
    const preload = `
      import { createRequire } from 'node:module'
      const { Miniflare } = createRequire(process.cwd() + '/package.json')('miniflare')
      const dispose = Miniflare.prototype.dispose
      Miniflare.prototype.dispose = async function () {
        if (process.platform === 'win32') process.emit('${name}')
        else process.kill(process.pid, '${name}')
        await dispose.call(this)
        console.log('finished dispose')
      }
    `
    try {
      const log = await interruptRunner(storage, preload, '--direct', '--calculator-only')
      assert.match(log, /PASS identity --calculator-only/)
      assert.match(log, new RegExp('Interrupted by ' + name + ' during identity teardown'))
      assert.equal(log.match(/finished dispose/g)?.length, 1)
      assert.deepEqual(await readdir(storage), [])
    } finally {
      await rm(storage, { recursive: true, force: true, maxRetries: 5 })
    }
  })
}

for (const [stage, name] of [['startup', 'SIGTERM'], ['startup', 'SIGINT'], ['restart', 'SIGTERM']]) {
  test(name + ' during stopped direct workerd ' + stage + ' releases only the owned child', {
    skip: process.platform === 'win32' && 'SIGSTOP requires POSIX',
  }, async () => {
    const { default: workerd } = createRequire(import.meta.url)('workerd')
    const storage = await mkdtemp(join(tmpdir(), 'splitparty-restart-'))
    // This unrelated workerd waits on stdin while the runner replaces its own.
    const control = spawn(workerd, ['serve', '--binary', '-'])
    const closed = new Promise(resolve => control.once('close', resolve))
    const preload = `
      import { channel } from 'node:diagnostics_channel'
      let count = 0
      channel('child_process').subscribe(({ process: child }) => {
        child.once('spawn', () => {
          if (!child.spawnfile.endsWith('/workerd') || !child.spawnargs.includes('serve')) return
          if (++count !== ${stage === 'startup' ? 1 : 2}) return
          child.kill('SIGSTOP')
          console.log('stopped workerd', child.pid)
          process.kill(process.pid, '${name}')
        })
      })
    `
    try {
      const log = await interruptRunner(storage, preload, '--direct')
      assert.match(log, new RegExp('Interrupted by ' + name))
      if (stage === 'startup') {
        assert.match(log, /Interrupted during setup migrations apply/)
        // The config pipe may already have drained when SIGSTOP arrives.
        assert.match(log, /EPIPE|Forced shutdown of stalled direct workerd/)
      } else {
        assert.match(log, /PASS setup migrations list[\s\S]*stopped workerd/)
        assert.match(log, /Interrupted during readiness/)
        assert.match(log, /Forced shutdown of stalled direct workerd/)
      }
      assert.doesNotMatch(log, /PASS readiness|deadline exceeded/)
      const pid = Number(log.match(/stopped workerd (\d+)/)[1])
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
      assert.equal(process.kill(control.pid, 0), true)
      assert.deepEqual(await readdir(storage), [])
    } finally {
      control.kill('SIGKILL')
      await closed
      await rm(storage, { recursive: true, force: true, maxRetries: 5 })
    }
  })
}

for (const fault of ['SIGTERM', 'deadline']) {
  test('legacy setup stops on ' + fault + ' before the second command or readiness', async () => {
    const storage = await mkdtemp(join(tmpdir(), 'splitparty-interrupt-'))
    // Interrupt the real CLI after its first spawn. Windows cannot send catchable SIGTERM.
    const preload = `
      import cp from 'node:child_process'
      import { syncBuiltinESMExports } from 'node:module'
      let expireSuite
      const timer = setTimeout
      globalThis.setTimeout = (fn, ms, ...args) => {
        if (ms === 180_000) expireSuite = fn
        return timer(fn, ms, ...args)
      }
      const spawn = cp.spawn
      cp.spawn = (file, args, options) => {
        const stalled = '${fault}' === 'deadline'
        const child = spawn(file, stalled ? ['-e', 'setInterval(() => {}, 1000)'] : args, options)
        console.log('started', child.pid, args[1], args[2])
        child.once('spawn', () => {
          if (stalled) expireSuite()
          else if (process.platform === 'win32') process.emit('SIGTERM')
          else process.kill(process.pid, 'SIGTERM')
        })
        return child
      }
      syncBuiltinESMExports()
    `
    try {
      const log = await interruptRunner(storage, preload, '--legacy-upgrade-only')
      assert.match(log, /^started \d+ d1 migrations/m)
      assert.match(log, /legacy setup migrations/)
      assert.match(log, fault === 'SIGTERM' ? /Interrupted by SIGTERM/ : /deadline exceeded/)
      assert.doesNotMatch(log, /readiness/)
      const children = [...log.matchAll(/^started (\d+)/gm)]
      assert.equal(children.length, 1, log)
      assert.throws(() => process.kill(Number(children[0][1]), 0), { code: 'ESRCH' })
      assert.deepEqual(await readdir(storage), [])
    } finally {
      await rm(storage, { recursive: true, force: true })
    }
  })
}
