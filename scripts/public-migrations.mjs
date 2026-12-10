import console from 'node:console'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync, readdirSync } from 'node:fs'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { configuredTarget, requireApprovedMigrations, verifyTarget } from './public-release.mjs'

const baseline = '61feebb5bb210980a64efd3c2111355087b00811'
const schemaQuery = `SELECT type, name, tbl_name, sql FROM sqlite_schema
  WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name != 'd1_migrations'
  ORDER BY type, name`
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const migrationTree = () => git('rev-parse', 'HEAD:migrations')
const enabled = () => process.env.PRODUCTION_MIGRATIONS_ENABLED === 'true'

export function pendingMigrations(source, applied) {
  if (new Set(source.map(name => name.slice(0, 4))).size !== source.length
    || source.some(name => !/^\d{4}_[a-z0-9_]+\.sql$/.test(name))
    || applied.length > source.length || applied.some((name, index) => name !== source[index])) {
    throw new Error('Production migration history must be an ordered prefix of the source')
  }
  return source.slice(applied.length)
}

export function checkSchema(migrationSql, remoteSchema) {
  const local = new DatabaseSync(':memory:')
  try {
    for (const sql of migrationSql) local.exec(sql)
    const normalized = rows => JSON.stringify(rows.map(row => [
      row.type, row.name, row.tbl_name, row.sql?.replaceAll('\r\n', '\n'),
    ]))
    if (normalized(local.prepare(schemaQuery).all()) !== normalized(remoteSchema)) {
      throw new Error('Production D1 schema differs from the applied source migrations')
    }
  } finally {
    local.close()
  }
}

function migrationNames() {
  git('merge-base', '--is-ancestor', baseline, 'HEAD')
  if (git('log', '--first-parent', '--diff-merges=first-parent', '--no-renames', '--format=',
    '--name-only', '--diff-filter=DMRTUXB', baseline + '..HEAD', '--', 'migrations/')) {
    throw new Error('Published migrations are immutable. Add a new SQL migration.')
  }
  return readdirSync('migrations').filter(name => name.endsWith('.sql')).sort()
}

async function remoteState(config, token) {
  const source = migrationNames()
  if (!token) throw new Error('The production D1 token is missing')
  const binding = config.d1_databases[0]
  const url = 'https://api.cloudflare.com/client/v4/accounts/' + config.account_id + '/d1/database/' + binding.database_id
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
  const metadata = await globalThis.fetch(url, {
    headers, redirect: 'error', signal: globalThis.AbortSignal.timeout(15000),
  })
  const database = metadata.ok ? await metadata.json() : null
  if (!database?.success || database.result?.uuid !== binding.database_id || database.result.name !== binding.database_name) {
    throw new Error('Cloudflare D1 identity verification failed')
  }
  const sql = 'SELECT name FROM d1_migrations ORDER BY id; ' + schemaQuery
  const response = await globalThis.fetch(url + '/query', {
    method: 'POST', body: JSON.stringify({ sql }), headers,
    redirect: 'error', signal: globalThis.AbortSignal.timeout(15000),
  })
  const data = response.ok ? await response.json() : null
  if (!data?.success || data.result?.length !== 2 || data.result.some(row => row.success !== true)) {
    throw new Error('Could not read production D1 migration history and schema')
  }
  const applied = data.result[0].results.map(row => row.name)
  const pending = pendingMigrations(source, applied)
  checkSchema(applied.map(name => readFileSync('migrations/' + name, 'utf8')), data.result[1].results)
  return pending
}

async function readPending() {
  if (!enabled()) {
    requireApprovedMigrations(process.env.PRODUCTION_MIGRATIONS_TREE ?? '', migrationTree())
    return []
  }
  return remoteState(configuredTarget(), process.env.CLOUDFLARE_D1_READ_TOKEN)
}

function requireCurrentMaster() {
  const current = git('ls-remote', '--exit-code', 'origin', 'refs/heads/master').split(/\s+/)[0]
  if (process.env.GITHUB_REPOSITORY !== 'AltPerson/splitparty' || process.env.GITHUB_REF !== 'refs/heads/master'
    || current !== process.env.GITHUB_SHA || current !== git('rev-parse', 'HEAD')) {
    throw new Error('Production migrations require the current master commit')
  }
}

async function apply() {
  if (!enabled()) throw new Error('Automatic production migrations are disabled')
  requireCurrentMaster()
  const configPath = 'wrangler.public.local.jsonc'
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const expected = configuredTarget()
  verifyTarget(config, expected.account_id, expected.d1_databases[0].database_id)
  const token = process.env.CLOUDFLARE_API_TOKEN
  const pending = await remoteState(config, token)
  if (pending.length) {
    requireCurrentMaster()
    execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js',
      'd1', 'migrations', 'apply', 'DB', '--remote', '--config', configPath], { stdio: 'inherit' })
    if ((await remoteState(config, token)).length) throw new Error('Production still has pending migrations')
  }
  console.log('Verified production schema after migration step')
}

if (process.argv[2] === 'plan') {
  const pending = await readPending()
  console.log(pending.length ? 'Pending migrations: ' + pending.join(', ') : 'No pending migrations')
  appendFileSync(process.env.GITHUB_OUTPUT, 'pending=' + Boolean(pending.length) + '\ntree=' + migrationTree() + '\n')
}
if (process.argv[2] === 'require-current-schema' && (await readPending()).length) {
  throw new Error('Production migrations must succeed before Worker deployment')
}
if (process.argv[2] === 'apply') await apply()
