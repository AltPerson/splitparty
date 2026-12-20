// Optional local workerd transport for environments where Wrangler's CLI cannot
// enumerate OS interfaces. This uses the same fixture and D1, without claiming TLS.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { trackLaunches } from '../ownership.mjs'
import { withCleanup } from './runner.mjs'
import { createMiniflare } from '../miniflare.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const require = createRequire(new URL('../../package.json', import.meta.url))
const migrationDirectory = join(root, 'migrations')
const migrationNames = readdirSync(migrationDirectory).filter(name => name.endsWith('.sql')).sort()

export async function createDirectRuntime(storage, signal) {
  const { Miniflare, convertV4MiniflareOptions, CoreHeaders } = require('miniflare')
  const { unstable_splitSqlQuery } = require('wrangler')
  const { build } = require('esbuild')
  const config = JSON.parse(readFileSync(new URL('./wrangler.jsonc', import.meta.url), 'utf8'))
  const script = (await build({ entryPoints: [join(root, 'test/identity/worker.ts')], bundle: true,
    write: false, format: 'esm', platform: 'neutral', external: ['node:*'] })).outputFiles[0].text
  const sqliteClasses = new Set(config.migrations.flatMap(migration => migration.new_sqlite_classes ?? []))
  const durableObjects = Object.fromEntries(config.durable_objects.bindings.map(binding => {
    assert.ok(sqliteClasses.has(binding.class_name), 'Test DO must use its declared SQLite migration')
    return [binding.name, { className: binding.class_name, useSQLite: true }]
  }))
  const options = (vars = []) => convertV4MiniflareOptions({
    resourcePersistencePath: join(storage, 'direct'),
    workers: [{ name: config.name, modules: true, script,
      compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
      d1Databases: Object.fromEntries(config.d1_databases.map(database => [database.binding, database.database_id])),
      durableObjects,
      bindings: Object.fromEntries(vars.map(value => {
        const separator = value.indexOf(':')
        assert.ok(separator > 0, 'Invalid test binding')
        return [value.slice(0, separator), value.slice(separator + 1)]
      })),
    }],
  })
  signal?.throwIfAborted()
  const owned = trackLaunches()
  let mf
  try {
    mf = owned.run(() => signal ? createMiniflare(Miniflare, options()) : new Miniflare(options()))
  } catch (error) {
    owned.unsubscribe()
    throw error
  }
  const database = () => mf.getD1Database('DB', config.name)
  let appliedOnce = false

  async function listMigrations() {
    const db = await database()
    const { results } = await db.prepare('SELECT name FROM d1_migrations ORDER BY id').all()
    return results.map(row => row.name)
  }

  return {
    async applyMigrations() {
      const db = await database()
      await db.prepare(`CREATE TABLE IF NOT EXISTS d1_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
        applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
      )`).run()
      const before = await listMigrations()
      const applied = new Set(before)
      const pending = migrationNames.filter(name => !applied.has(name))
      for (const name of pending) {
        signal?.throwIfAborted()
        const sql = unstable_splitSqlQuery(readFileSync(join(migrationDirectory, name), 'utf8'))
        await db.batch([...sql.map(statement => db.prepare(statement)),
          db.prepare('INSERT INTO d1_migrations(name) VALUES (?)').bind(name)])
      }
      assert.deepEqual(await listMigrations(), migrationNames, 'Direct D1 migration ledger differs from source')
      assert.equal(pending.length, appliedOnce ? 0 : migrationNames.length,
        'Fresh migration application or repeated-apply idempotence failed')
      appliedOnce = true
    },
    async verifyMigrations() {
      assert.deepEqual(await listMigrations(), migrationNames, 'Direct D1 has missing or extra migrations')
    },
    async start(vars) {
      // Same persistence root and binding identities keep D1 across protocol/var restarts.
      signal?.throwIfAborted()
      await owned.run(() => mf.setOptions(options(vars)))
    },
    async dispatchFetch(url, init) {
      if ((init.method !== 'GET' && init.method !== 'HEAD') || init.body === undefined) {
        return mf.dispatchFetch(url, init)
      }
      // Undici rejects GET bodies before workerd. Preserve the existing malformed
      // request assertion through Miniflare's own exported forwarding
      // header, as used by its dispatchFetch transport. This remains local HTTP.
      const runtimeUrl = new URL(new URL(url).pathname + new URL(url).search, await mf.ready)
      return new Promise((resolve, reject) => {
        const request = httpRequest(runtimeUrl, {
          method: init.method, signal: init.signal,
          headers: { ...init.headers, [CoreHeaders.ORIGINAL_URL]: String(url), [CoreHeaders.DISABLE_PRETTY_ERROR]: 'true' },
        }, response => {
          response.setEncoding('utf8')
          let body = ''
          response.on('data', chunk => { body += chunk })
          response.once('error', reject)
          response.once('end', () => resolve(new globalThis.Response(body || null, {
            status: response.statusCode, headers: response.headers,
          })))
        })
        request.once('error', reject)
        request.end(init.body)
      })
    },
    dispose(removeStorage) {
      return withCleanup(async () => {
        // setOptions may be waiting on a stopped replacement workerd. Free it
        // before the outer teardown deadline, then await the same disposal.
        const disposed = mf.dispose()
        const forced = await Promise.race([disposed.then(() => false), delay(5000, true, { ref: false })])
        if (forced) {
          await owned.stopRemaining({ childrenOnly: true })
          await disposed
        }
        return forced
      }, async () => {
        owned.unsubscribe()
        // A broken startup pipe can reject dispose. Only release storage after
        // the last owned child and listener have actually stopped.
        await owned.stopRemaining()
        await removeStorage?.()
      })
    },
  }
}
